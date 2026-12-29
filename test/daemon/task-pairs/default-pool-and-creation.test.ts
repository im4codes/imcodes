/**
 * No execution pool configured (owner rule, 2026-10): a pair no longer waits for the user. Its executor and auditor come from the Brain's
 * idle same-vendor secondary-tier sub-sessions (sonnet for an anthropic Brain, gpt-6-sol for openai); pair_create CREATES the missing ones
 * by one deterministic rule, capped per project (10 pairs = 20 sessions), marked for recycling, and removes what it made when anything fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextNamespace } from '../../../shared/context-types.js';
import { MEMORY_MCP_TOOL_NAMES } from '../../../shared/memory-mcp-contracts.js';
import {
  SUPERVISION_EXECUTION_SELECTION_SOURCES,
  SUPERVISION_TIER_PAIRS,
  isDefaultSecondaryTierTarget,
  supervisionSecondaryLaunchModelOfFamily,
  supervisionSecondaryModelOfFamily,
} from '../../../shared/supervision-execution-pool.js';
import {
  TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT,
  TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT,
  TASK_PAIR_CREATED_SESSION_REASONS,
  TASK_PAIR_CREATED_SESSION_SOURCE,
  type TaskPairCreatedSessionMetadata,
} from '../../../shared/task-pair.js';
import type { McpRuntimeCaller } from '../../../src/daemon/memory-mcp-caller.js';
import { createMemoryMcpToolHandlers } from '../../../src/daemon/memory-mcp-tools.js';
import { listSessions, removeSession, upsertSession, getSession, type SessionRecord } from '../../../src/store/session-store.js';
import { setTaskPairDeliveryDepsForTests } from '../../../src/daemon/task-pairs/delivery.js';
import * as supervisionAutoProvision from '../../../src/daemon/supervision-auto-provision.js';
import { TaskPairStore, getTaskPairStore, setTaskPairStoreForTests } from '../../../src/daemon/task-pairs/store.js';
import { taskPairService } from '../../../src/daemon/task-pairs/service.js';
import { TaskPairAutomation } from '../../../src/daemon/task-pairs/scheduler.js';
import {
  describeDefaultSelection,
  describeExecutionSelection,
  isDefaultSecondarySession,
  listDefaultPoolSessions,
  listTaskPairCandidates,
} from '../../../src/daemon/task-pairs/pool.js';
import {
  ensurePairSessions,
  planDefaultCreations,
  resolveCreationConfig,
  setPairSessionCreationDepsForTests,
} from '../../../src/daemon/task-pairs/session-creation.js';
import { createPairSubSession, listPairCreatedSessions } from '../../../src/daemon/supervision-auto-provision.js';
import { runExclusive } from '../../../src/util/keyed-mutex.js';
import { normalizeSessionSupervisionSnapshot, SUPERVISION_MODE } from '../../../shared/supervision-config.js';

const PROJECT = 'defproj';
const BRAIN = 'deck_defproj_brain';
const caller: McpRuntimeCaller = {
  userId: 'u', namespace: { scope: 'user_private', userId: 'u', projectId: PROJECT } as ContextNamespace,
  sessionName: BRAIN, projectName: PROJECT, projectRoot: '/tmp/defproj', serverId: 'srv', transport: 'in_process',
};

function session(name: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name, projectName: PROJECT, role: 'w1', agentType: 'claude-code-sdk', projectDir: '/tmp/defproj', state: 'idle',
    sessionInstanceId: `instance_${name}`, runtimeEpoch: `epoch_${name}`, restarts: 0, restartTimestamps: [], createdAt: 1, updatedAt: 1, ...extra,
  } as SessionRecord;
}
const brainRecord = (extra: Partial<SessionRecord> = {}): SessionRecord => session(BRAIN, { role: 'brain', ...extra });
const sonnet = (name: string, extra: Partial<SessionRecord> = {}): SessionRecord => session(name, { parentSession: BRAIN, activeModel: 'claude-sonnet-5', ...extra });
const marker = (over: Partial<TaskPairCreatedSessionMetadata> = {}): TaskPairCreatedSessionMetadata => ({
  autoCreated: true, source: TASK_PAIR_CREATED_SESSION_SOURCE, createdBy: BRAIN, pairTaskId: 'tsk_old', role: 'executor',
  reason: TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT, createdAt: 1, ...over,
});

describe('the secondary tier per provider family comes from one shared table', () => {
  it('maps anthropic -> sonnet, openai -> gpt-6-sol, deepseek -> pro, and only the secondary model counts', () => {
    expect(SUPERVISION_TIER_PAIRS.map((tier) => [tier.providerFamily, tier.auditor])).toEqual([
      ['openai', 'gpt-6-sol'], ['anthropic', 'claude-sonnet'], ['google', 'gemini-flash'], ['deepseek', 'deepseek-pro'],
    ]);
    expect(supervisionSecondaryModelOfFamily('anthropic')).toBe('claude-sonnet');
    expect(supervisionSecondaryLaunchModelOfFamily('anthropic')).toBe('sonnet');
    expect(supervisionSecondaryLaunchModelOfFamily('openai')).toBe('gpt-6-sol');
    expect(supervisionSecondaryLaunchModelOfFamily('google')).toBe('gemini-helium-high');
    expect(supervisionSecondaryLaunchModelOfFamily('deepseek')).toBeUndefined();
    const check = (brainFamily: string, targetFamily: string, targetModel: string) => isDefaultSecondaryTierTarget({ brainFamily, targetFamily, targetModel });
    expect(check('anthropic', 'anthropic', 'claude-sonnet-5')).toBe(true);
    expect(check('anthropic', 'anthropic', 'claude-opus-5-5')).toBe(false); // flagship
    expect(check('anthropic', 'anthropic', 'claude-haiku-4-5')).toBe(false); // small
    expect(check('anthropic', 'openai', 'gpt-6-sol')).toBe(false); // another vendor
    expect(check('openai', 'openai', 'gpt-6-sol')).toBe(true);
    expect(check('openai', 'openai', 'gpt-6-luna')).toBe(false);
    expect(check('google', 'google', 'gemini-3.8-flash-high')).toBe(true);
    expect(check('google', 'google', 'gemini-4-hydrogen-high')).toBe(true);
    expect(check('google', 'google', 'gemini-helium-high')).toBe(true);
    expect(check('google', 'google', 'gemini-4-argon-medium')).toBe(true);
    expect(check('unknown', 'unknown', 'claude-sonnet-5')).toBe(false); // a family without a tier row has no default
  });
});

describe('the no-pool default pick', () => {
  const sessions = [
    brainRecord(),
    sonnet('deck_sub_s1', { updatedAt: 5 }),
    sonnet('deck_sub_s2', { updatedAt: 1 }),
    sonnet('deck_sub_busy', { state: 'running' }),
    session('deck_sub_opus', { parentSession: BRAIN, activeModel: 'claude-opus-5-5' }),
    session('deck_sub_gpt', { parentSession: BRAIN, agentType: 'codex-sdk', activeModel: 'gpt-6-sol' }),
    sonnet('deck_sub_other', { parentSession: 'deck_other_brain', projectName: 'other' }),
  ];
  const deps = { listSessions: () => sessions, getSession: (name: string) => sessions.find((entry) => entry.name === name), hasPendingMessages: () => false };

  it('lists idle same-vendor secondary-tier sub-sessions, longest idle first, for either role', () => {
    for (const role of ['executor', 'auditor'] as const) {
      expect(listTaskPairCandidates({ brain: BRAIN, role, pool: 'primary', exclude: new Set() }, deps).map((entry) => entry.name)).toEqual(['deck_sub_s2', 'deck_sub_s1']);
    }
    // a busy default session still counts as an existing default (it frees up) but is not an idle candidate
    expect(listDefaultPoolSessions(BRAIN, new Set([BRAIN]), deps).map((entry) => entry.name).sort()).toEqual(['deck_sub_busy', 'deck_sub_s1', 'deck_sub_s2']);
    expect(isDefaultSecondarySession(sessions[0]!, sessions[5]!)).toBe(false);
  });

  it('an openai Brain gets its gpt-6-sol sessions, not claude sonnet', () => {
    const openaiBrain = brainRecord({ agentType: 'codex-sdk' });
    const records = [openaiBrain, sonnet('deck_sub_s1'), session('deck_sub_sol', { parentSession: BRAIN, agentType: 'codex-sdk', activeModel: 'gpt-6-sol' })];
    const picked = listTaskPairCandidates({ brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set() }, { listSessions: () => records, getSession: (name: string) => records.find((entry) => entry.name === name), hasPendingMessages: () => false });
    expect(picked.map((entry) => entry.name)).toEqual(['deck_sub_sol']);
  });

  it('says which session was chosen and why', () => {
    expect(describeDefaultSelection(BRAIN, 'deck_sub_s1', deps)).toContain('deck_sub_s1');
    expect(describeDefaultSelection(BRAIN, 'deck_sub_s1', deps)).toMatch(/idle, same vendor anthropic, secondary tier/);
    const selection = describeExecutionSelection(BRAIN, { executor: 'deck_sub_s1', auditor: 'deck_sub_s2' }, { executorNamed: false, auditorNamed: false }, deps);
    expect(selection.executor).toMatchObject({ session: 'deck_sub_s1', source: SUPERVISION_EXECUTION_SELECTION_SOURCES.DEFAULT_SAME_VENDOR_SECONDARY });
    expect(describeExecutionSelection(BRAIN, { executor: 'deck_sub_s1' }, { executorNamed: true, auditorNamed: false }, deps).executor.source).toBe(SUPERVISION_EXECUTION_SELECTION_SOURCES.EXPLICIT);
  });
});

describe('queue admission with no pool uses the default, with distinct sessions and a visible reason', () => {
  const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
  let now = 1_800_000_000_000;
  let sent: Array<{ target: string; text: string; id: string }>;
  let automation: TaskPairAutomation;
  const names = ['deck_sub_a', 'deck_sub_b', 'deck_sub_c', 'deck_sub_d'];
  beforeEach(() => {
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    sent = [];
    setTaskPairDeliveryDepsForTests({ send: async (target, text, id) => { sent.push({ target, text, id }); } });
    upsertSession(brainRecord());
    automation = new TaskPairAutomation({ now: () => now, importLegacy: () => undefined });
    taskPairService.setScheduler(automation);
    vi.spyOn(supervisionAutoProvision, 'provisionSupervisionTarget').mockResolvedValue({ ok: false, reason: 'launch_failed' });
    vi.spyOn(taskPairService, 'prepareWorkspace').mockResolvedValue({ ok: true, workspace: undefined });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    taskPairService.setScheduler(undefined);
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    for (const name of [BRAIN, ...names]) removeSession(name);
    if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
    else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
  });
  const marker = async (text: string) => {
    taskPairService.ingestText(PROJECT, BRAIN, text, `defpool-${Math.random()}`, now);
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const queue = (taskId: string, attrs = '') => marker(`<!-- IMCODES_TASK QUEUE ${taskId}${attrs ? ` ${attrs}` : ''} -->\nbrief\n<!-- IMCODES_TASK_END ${taskId} -->`);
  const pairOf = (taskId: string) => getTaskPairStore().getPair(PROJECT, taskId)!.state;
  /**
   * One heartbeat, then every background operation the service tracked (the QUEUE marker starts the queue run in the background, and the
   * Brain line is the last thing that run sends). The heartbeat alone only waits for a run it finds in flight; the assertions below must not
   * depend on which side of that the clock fell, so they wait for the service to be idle -- an event, never a wall-clock budget.
   */
  const settle = async () => {
    await automation.tick();
    await taskPairService.waitForIdle();
  };
  /** The message the scheduler sent to `target` for `reason`, once the background work is done. */
  const sentTo = async (target: string, reason: string) => {
    await vi.waitFor(() => { expect(sent.some((entry) => entry.target === target && entry.id.includes(reason))).toBe(true); }, { timeout: 20_000, interval: 20 });
    return sent.find((entry) => entry.target === target && entry.id.includes(reason))!;
  };

  it('two default sessions: executor and auditor are different sessions, and the Brain line names the default and the reason', async () => {
    upsertSession(sonnet('deck_sub_a')); upsertSession(sonnet('deck_sub_b', { updatedAt: 2 }));
    await queue('D1');
    await settle();
    const pair = pairOf('D1');
    expect(pair.status).toBe('working');
    expect(new Set([pair.executor, pair.auditor]).size).toBe(2);
    expect([pair.executor, pair.auditor].sort()).toEqual(['deck_sub_a', 'deck_sub_b']);
    const line = await sentTo(BRAIN, 'brain-line-dispatch');
    expect(line.text).toContain('default_same_vendor_secondary');
    expect(line.text).toMatch(/idle, same vendor anthropic, secondary tier/);
  });

  it('ONE default session cannot audit itself: the pair waits and Brain is told it needs two (or a named auditor), nothing is silently cross-vendor', async () => {
    upsertSession(sonnet('deck_sub_a'));
    upsertSession(session('deck_sub_b', { parentSession: BRAIN, agentType: 'codex-sdk', activeModel: 'gpt-6-sol' }));
    await queue('D2');
    await settle();
    const pair = pairOf('D2');
    expect(pair.status).toBe('queued');
    expect(pair.flags).toContain('no_pool_configured');
    const ask = await sentTo(BRAIN, 'brain-no-pool-ask');
    expect(ask.text).toContain('2 distinct');
    expect(ask.text).toContain('execution_pool_set');
    expect(pair.executor).toBeUndefined();
  });

  it('naming the auditor with one default session starts the pair (explicit choices still win)', async () => {
    upsertSession(sonnet('deck_sub_a'));
    upsertSession(session('deck_sub_b', { parentSession: BRAIN, agentType: 'codex-sdk', activeModel: 'gpt-5.5' }));
    await queue('D3', 'auditor=deck_sub_b');
    await settle();
    expect(pairOf('D3')).toMatchObject({ status: 'working', executor: 'deck_sub_a', auditor: 'deck_sub_b' });
  });

  it('concurrent pairs never share a session: three default sessions fill one pair, the second waits for capacity', async () => {
    for (const name of names.slice(0, 3)) upsertSession(sonnet(name));
    await Promise.all([queue('C1'), queue('C2')]);
    await settle();
    const [c1, c2] = [pairOf('C1'), pairOf('C2')];
    const working = [c1, c2].filter((pair) => pair.status === 'working');
    expect(working).toHaveLength(1);
    const used = [working[0]!.executor, working[0]!.auditor];
    expect(new Set(used).size).toBe(2);
    const waiting = [c1, c2].find((pair) => pair.status === 'queued')!;
    expect(waiting.executor ?? waiting.auditor).toBeUndefined();
  });
});

describe('creation: one deterministic rule', () => {
  it('plans exactly the shortfall, never negative, never above the cap room', () => {
    expect(planDefaultCreations({ unsettledRoles: 2, idleDefaultSessions: 0, capRoom: 20 })).toBe(2);
    expect(planDefaultCreations({ unsettledRoles: 2, idleDefaultSessions: 1, capRoom: 20 })).toBe(1);
    expect(planDefaultCreations({ unsettledRoles: 2, idleDefaultSessions: 2, capRoom: 20 })).toBe(0);
    expect(planDefaultCreations({ unsettledRoles: 1, idleDefaultSessions: 5, capRoom: 20 })).toBe(0);
    expect(planDefaultCreations({ unsettledRoles: 2, idleDefaultSessions: 0, capRoom: 1 })).toBe(1);
    expect(planDefaultCreations({ unsettledRoles: 2, idleDefaultSessions: 0, capRoom: 0 })).toBe(0);
  });

  /** An in-memory project: createSession adds a ready sonnet session carrying the marker, like the real launch does. */
  function world(initial: SessionRecord[], options: { failOn?: number } = {}) {
    const records = new Map<string, SessionRecord>(initial.map((entry) => [entry.name, entry]));
    const calls: Array<{ role?: string; model: string; label: string; metadata: unknown }> = [];
    const stopped: string[] = [];
    let launches = 0;
    const deps = {
      listSessions: () => [...records.values()],
      getSession: (name: string) => records.get(name),
      hasPendingMessages: () => false,
      createSession: async (request: Parameters<NonNullable<Parameters<typeof ensurePairSessions>[1]>['createSession'] & object>[0]) => {
        launches += 1;
        if (options.failOn === launches) return { ok: false as const, reason: 'launch_failed' as const, detail: 'boom' };
        const name = `deck_sub_pair_auto_${launches}_${request.metadata.pairTaskId}_${request.metadata.role}`;
        const record = sonnet(name, { activeModel: request.config.model, pairCreatedMetadata: { ...request.metadata, autoCreated: true, source: TASK_PAIR_CREATED_SESSION_SOURCE, createdAt: 1 } as TaskPairCreatedSessionMetadata, label: request.label });
        records.set(name, record);
        calls.push({ role: request.metadata.role, model: request.config.model, label: request.label, metadata: request.metadata });
        return { ok: true as const, target: record, created: true };
      },
      stopSession: async (name: string) => { stopped.push(name); records.delete(name); return true; },
    };
    return { records, calls, stopped, deps };
  }
  const base = { brain: BRAIN, project: PROJECT, taskId: 'tsk_new', title: 'Fix the login retry' };

  it('nothing idle: creates a sonnet executor and a different sonnet auditor, marked and labelled for the pair', async () => {
    const w = world([brainRecord()]);
    const result = await ensurePairSessions(base, w.deps);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.created.map((entry) => entry.role).sort()).toEqual(['auditor', 'executor']);
    expect(result.executor).not.toBe(result.auditor);
    expect(w.calls.map((call) => call.model)).toEqual(['sonnet'.length ? expect.stringMatching(/sonnet/) : '', expect.stringMatching(/sonnet/)].map(String).length ? [expect.stringMatching(/sonnet/), expect.stringMatching(/sonnet/)] : []);
    expect(w.calls.map((call) => call.label)).toEqual(['Pair executor', 'Pair auditor']);
    expect(w.calls[0]!.label).not.toContain('tsk_new');
    expect(w.calls[0]!.label).not.toContain('Fix the login retry');
    expect(w.calls[0]!.metadata).toMatchObject({ createdBy: BRAIN, pairTaskId: 'tsk_new', role: 'executor', reason: TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT });
  });

  it('one idle default session: it is reused (picked later) and only the missing one is created', async () => {
    const w = world([brainRecord(), sonnet('deck_sub_idle')]);
    const result = await ensurePairSessions(base, w.deps);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.role).toBe('auditor');
    expect(result.executor).toBeUndefined(); // left to the normal pick: the idle session
    expect(result.auditor).toBe(result.created[0]!.session);
  });

  it('two idle default sessions: nothing is created', async () => {
    const w = world([brainRecord(), sonnet('deck_sub_i1'), sonnet('deck_sub_i2')]);
    const result = await ensurePairSessions(base, w.deps);
    expect(result).toMatchObject({ ok: true, created: [] });
    expect(w.calls).toHaveLength(0);
  });

  it('a named executor and a named auditor never create anything; a named executor alone creates just the auditor', async () => {
    const w = world([brainRecord(), session('deck_sub_x', { parentSession: BRAIN }), session('deck_sub_y', { parentSession: BRAIN })]);
    expect(await ensurePairSessions({ ...base, executor: 'deck_sub_x', auditor: 'deck_sub_y' }, w.deps)).toMatchObject({ ok: true, created: [] });
    const result = await ensurePairSessions({ ...base, executor: 'deck_sub_x' }, w.deps);
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.created.map((entry) => entry.role)).toEqual(['auditor']);
    // a named model settles the role too
    expect(await ensurePairSessions({ ...base, executorModel: 'gpt-5.5', auditorModel: 'opus' }, w.deps)).toMatchObject({ ok: true, created: [] });
    // auditor=none needs only an executor
    const none = await ensurePairSessions({ ...base, auditor: 'none' }, world([brainRecord()]).deps);
    expect(none).toMatchObject({ ok: true });
    if (none.ok) expect(none.created.map((entry) => entry.role)).toEqual(['executor']);
  });

  it('a configured pool reuses idle members, auto-creates missing executor/auditor (preferring cross-vendor), and explicit create still works', async () => {
    const pools = {
      state: 'configured' as const,
      economyTaskPool: {
        configs: [{ model: 'haiku', agentType: 'claude-code-sdk', runtimeType: 'transport' as const, capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:haiku', providerFamily: 'anthropic', role: 'both' as const }],
        controls: { leaseMs: 900000, maxSpawned: 15, changeBudget: 40, maxConcurrency: 15, auditHeadroomPerProviderFamily: 1 },
      },
      primaryDevelopmentPool: {
        configs: [
          { model: 'sonnet', agentType: 'claude-code-sdk', runtimeType: 'transport' as const, capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:sonnet', providerFamily: 'anthropic', role: 'both' as const },
          { model: 'gpt-6-sol', agentType: 'codex-sdk', runtimeType: 'transport' as const, capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-6-sol', providerFamily: 'openai', role: 'auditor' as const },
        ],
        controls: { leaseMs: 1800000, maxSpawned: 30, changeBudget: 200, maxConcurrency: 15, auditHeadroomPerProviderFamily: 1 },
      },
    };
    const configured = brainRecord({ transportConfig: { supervision: normalizeSessionSupervisionSnapshot({ mode: SUPERVISION_MODE.OFF, executionPools: pools }) } } as Partial<SessionRecord>);
    const wZero = world([configured]);
    const autoCreated = await ensurePairSessions(base, wZero.deps);
    expect(autoCreated).toMatchObject({
      ok: true,
      created: [
        { role: 'executor', reason: TASK_PAIR_CREATED_SESSION_REASONS.CONFIGURED_POOL },
        { role: 'auditor', reason: TASK_PAIR_CREATED_SESSION_REASONS.CONFIGURED_POOL },
      ],
    });
    expect(wZero.calls.map((c) => c.model)).toEqual(['sonnet', 'gpt-6-sol']);

    const wExplicit = world([configured]);
    const explicit = await ensurePairSessions({ ...base, createExecutor: {} }, wExplicit.deps);
    expect(explicit).toMatchObject({ ok: true });
    if (explicit.ok) {
      expect(explicit.created).toMatchObject([
        { role: 'executor', reason: TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT },
        { role: 'auditor', reason: TASK_PAIR_CREATED_SESSION_REASONS.CONFIGURED_POOL },
      ]);
      expect(wExplicit.calls[0]!.model).toBe('sonnet');
      expect(wExplicit.calls[1]!.model).toBe('gpt-6-sol');
    }

    // Idle executor (role: both) is reused and NOT double-assigned as auditor; only missing auditor is created.
    const idleBoth = sonnet('deck_sub_idle_both', { parentSession: BRAIN, runtimeType: 'transport', activeModel: 'sonnet' });
    const wOneIdle = world([configured, idleBoth]);
    const oneIdle = await ensurePairSessions(base, wOneIdle.deps);
    expect(oneIdle).toMatchObject({
      ok: true,
      executor: 'deck_sub_idle_both',
      created: [{ role: 'auditor', reason: TASK_PAIR_CREATED_SESSION_REASONS.CONFIGURED_POOL }],
    });
    expect(oneIdle.ok && oneIdle.auditor).not.toBe('deck_sub_idle_both');
  });

  it('explicit create: a model, a family, conflicts with a named role, and an unknown model are all handled', async () => {
    const w = world([brainRecord()]);
    const withModel = await ensurePairSessions({ ...base, auditor: 'none', createExecutor: { model: 'gpt-6-sol' } }, w.deps);
    expect(withModel).toMatchObject({ ok: true });
    expect(w.calls[0]!.model).toBe('gpt-6-sol');
    const withGemini = await ensurePairSessions({ ...base, auditor: 'none', createExecutor: { model: 'gemini-3.8-flash-high' } }, w.deps);
    expect(withGemini).toMatchObject({ ok: true });
    expect(w.calls[1]!.model).toBe('gemini-3.8-flash-high');
    const withArgon = await ensurePairSessions({ ...base, auditor: 'none', createExecutor: { model: 'gemini-4-argon-medium' } }, w.deps);
    expect(withArgon).toMatchObject({ ok: true });
    expect(w.calls[2]!.model).toBe('gemini-4-argon-medium');
    const googleBrain = brainRecord({ agentType: 'agy-sdk' });
    expect(resolveCreationConfig(googleBrain, undefined)).toMatchObject({
      ok: true,
      config: { providerFamily: 'google', model: 'gemini-helium-high', agentType: 'agy-sdk', runtimeType: 'transport' },
    });
    expect(await ensurePairSessions({ ...base, executor: 'deck_sub_x', createExecutor: {} }, w.deps)).toMatchObject({ ok: false, error: expect.stringContaining('createExecutor cannot be combined') });
    expect(await ensurePairSessions({ ...base, auditorModel: 'opus', createAuditor: {} }, w.deps)).toMatchObject({ ok: false, error: expect.stringContaining('createAuditor cannot be combined') });
    expect(await ensurePairSessions({ ...base, auditor: 'none', createExecutor: { model: 'no-such-model-xyz' } }, world([brainRecord()]).deps)).toMatchObject({ ok: false, error: expect.stringContaining('cannot be launched') });
    expect(resolveCreationConfig(brainRecord(), { providerFamily: 'deepseek' })).toMatchObject({ ok: false, error: expect.stringContaining('no default secondary model') });
    expect(resolveCreationConfig(brainRecord(), undefined)).toMatchObject({ ok: true, config: { providerFamily: 'anthropic' } });
  });

  describe(`the cap: ${TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT} pairs = ${TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT} sessions`, () => {
    const MAX_PAIRS = TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT;
    const MAX_SESSIONS = TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT;
    // Busy default sessions (they free up): at the cap pair_create creates nothing more and the pair queues for them.
    const made = (count: number): SessionRecord[] => Array.from({ length: count }, (_, i) => sonnet(`deck_sub_made_${i}`, { state: 'running', pairCreatedMetadata: marker({ pairTaskId: `tsk_${i}` }) }));
    // Pair-created sessions that are NOT default candidates (opus): at the cap nothing can ever fill the roles.
    const madeOther = (count: number): SessionRecord[] => Array.from({ length: count }, (_, i) => session(`deck_sub_other_${i}`, { parentSession: BRAIN, activeModel: 'claude-opus-5-5', pairCreatedMetadata: marker({ pairTaskId: `tsk_${i}` }) }));

    it('is defined as 15 pairs of two sessions', () => {
      expect(TASK_PAIR_AUTO_CREATED_PAIR_MAX_PER_PROJECT).toBe(15);
      expect(TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT).toBe(30);
    });

    it('exactly 15 pairs (30 sessions) exist and all are busy: nothing is created and the pair waits for them; if they could never serve, it is an error naming the 15 pairs', async () => {
      const waiting = world([brainRecord(), ...made(MAX_SESSIONS)]);
      expect(await ensurePairSessions(base, waiting.deps)).toMatchObject({ ok: true, created: [] });
      expect(waiting.calls).toHaveLength(0);
      const stuck = world([brainRecord(), ...madeOther(MAX_SESSIONS)]);
      const result = await ensurePairSessions(base, stuck.deps);
      expect(stuck.calls).toHaveLength(0);
      expect(result.ok).toBe(false);
      if (!result.ok) { expect(result.error).toContain(`${MAX_PAIRS} pairs`); expect(result.error).toContain(`${MAX_SESSIONS} sessions`); }
    });

    it('the 15th pair still fits (28 exist), and a 16th pair beyond 30 does not', async () => {
      const w = world([brainRecord(), ...made(MAX_SESSIONS - 2)]);
      const fifteenth = await ensurePairSessions(base, w.deps);
      expect(fifteenth).toMatchObject({ ok: true });
      expect(w.calls).toHaveLength(2);
      expect(listPairCreatedSessions(PROJECT, w.deps.listSessions())).toHaveLength(MAX_SESSIONS);
      // the 16th pair creates nothing (the new sessions are idle here, so it simply reuses them)
      const sixteenth = await ensurePairSessions({ ...base, taskId: 'tsk_sixteen' }, w.deps);
      expect(sixteenth).toMatchObject({ ok: true, created: [] });
      expect(w.calls).toHaveLength(2);
      const stuck = world([brainRecord(), ...madeOther(MAX_SESSIONS)]);
      expect((await ensurePairSessions({ ...base, taskId: 'tsk_sixteen' }, stuck.deps)).ok).toBe(false);
    });

    it('one slot left: creates what fits and the other role reuses an idle session (a pair that created only one session uses one slot)', async () => {
      const w = world([brainRecord(), ...made(MAX_SESSIONS - 1), sonnet('deck_sub_idle')]);
      const result = await ensurePairSessions(base, w.deps);
      expect(result).toMatchObject({ ok: true });
      expect(w.calls).toHaveLength(1);
      expect(listPairCreatedSessions(PROJECT, w.deps.listSessions())).toHaveLength(MAX_SESSIONS);
    });

    it('an explicit create over the cap is an error and creates nothing', async () => {
      const w = world([brainRecord(), ...made(MAX_SESSIONS - 1)]);
      const result = await ensurePairSessions({ ...base, auditor: 'none', createExecutor: {} }, w.deps);
      expect(result).toMatchObject({ ok: true }); // 29 + 1 fits
      const again = await ensurePairSessions({ ...base, taskId: 'tsk_b', auditor: 'none', createExecutor: {} }, w.deps);
      expect(again).toMatchObject({ ok: false, error: expect.stringContaining(`${MAX_PAIRS} pairs`) });
    });

    it('a recycled (removed) session frees its slot', async () => {
      const w = world([brainRecord(), ...madeOther(MAX_SESSIONS)]);
      expect((await ensurePairSessions(base, w.deps)).ok).toBe(false);
      w.records.delete('deck_sub_other_0'); w.records.delete('deck_sub_other_1');
      expect(await ensurePairSessions(base, w.deps)).toMatchObject({ ok: true });
      expect(w.calls).toHaveLength(2);
    });

    it('sessions of another project do not count', async () => {
      const foreign = Array.from({ length: MAX_SESSIONS }, (_, i) => sonnet(`deck_sub_foreign_${i}`, { parentSession: 'deck_other_brain', projectName: 'otherproj', pairCreatedMetadata: marker({ pairTaskId: `tsk_f${i}` }) }));
      const w = world([brainRecord(), ...foreign]);
      expect(await ensurePairSessions(base, w.deps)).toMatchObject({ ok: true });
      expect(w.calls).toHaveLength(2);
    });
  });

  it('a failed creation removes the sessions already created in the call and creates nothing else', async () => {
    const w = world([brainRecord()], { failOn: 2 });
    const result = await ensurePairSessions(base, w.deps);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Nothing was created for this pair') });
    expect(w.stopped).toHaveLength(1);
    expect(listPairCreatedSessions(PROJECT, w.deps.listSessions())).toHaveLength(0);
  });

  it('simultaneous pair_creates under the per-Brain lock neither over-create nor share a session', async () => {
    const w = world([brainRecord()]);
    const results = await Promise.all([1, 2, 3].map((n) => runExclusive(`pair-create:${PROJECT}:${BRAIN}`, async () => {
      const result = await ensurePairSessions({ ...base, taskId: `tsk_c${n}` }, w.deps);
      // what pair_create does next: the pair holds its sessions, so they are no longer idle for the next caller
      if (result.ok) for (const entry of result.created) w.records.set(entry.session, { ...w.records.get(entry.session)!, state: 'running' });
      return result;
    })));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(w.calls).toHaveLength(6); // three pairs of two, no more
    const all = results.flatMap((result) => (result.ok ? result.created.map((entry) => entry.session) : []));
    expect(new Set(all).size).toBe(6);
  });
});

describe('createPairSubSession shares the launch path and cleans up after itself', () => {
  const parent = brainRecord();
  function harness(overrides: Partial<Parameters<typeof createPairSubSession>[1]> = {}) {
    const records = new Map<string, SessionRecord>([[BRAIN, parent]]);
    let clock = 1_000;
    const started: Array<Record<string, unknown>> = [];
    const stopped: string[] = [];
    const deps = {
      now: () => clock,
      wait: async () => { clock += 10; },
      readyTimeoutMs: 50,
      listSessions: () => [...records.values()],
      getSession: (name: string) => records.get(name),
      startSubSession: async (sub: { id: string; label?: string | null; pairCreatedMetadata?: TaskPairCreatedSessionMetadata | null; requestedModel?: string | null }) => {
        started.push(sub as unknown as Record<string, unknown>);
        records.set(`deck_sub_${sub.id}`, sonnet(`deck_sub_${sub.id}`, { label: sub.label ?? undefined, pairCreatedMetadata: sub.pairCreatedMetadata ?? undefined }));
      },
      stopSubSession: async (name: string) => { stopped.push(name); records.delete(name); return true; },
      ...overrides,
    };
    return { records, started, stopped, deps };
  }
  const request = {
    parentSessionName: BRAIN,
    config: resolveCreationConfig(parent, undefined).ok ? (resolveCreationConfig(parent, undefined) as { ok: true; config: never }).config : (undefined as never),
    label: 'Pair tsk_new executor: x',
    idempotencyKey: 'tsk_new:executor',
    metadata: { createdBy: BRAIN, pairTaskId: 'tsk_new', role: 'executor' as const, reason: TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT },
  };

  it('launches through startSubSession with the marker, the label, the secondary model and the Brain as parent; a retry reuses the same session', async () => {
    const h = harness();
    const first = await createPairSubSession(request, h.deps);
    expect(first).toMatchObject({ ok: true, created: true });
    expect(h.started).toHaveLength(1);
    expect(h.started[0]).toMatchObject({ parentSession: BRAIN, fresh: true, label: 'Pair tsk_new executor: x', pairCreatedMetadata: { autoCreated: true, source: 'pair_create', createdBy: BRAIN, pairTaskId: 'tsk_new', role: 'executor' } });
    expect(String(h.started[0]!.requestedModel)).toMatch(/sonnet/);
    const again = await createPairSubSession(request, h.deps);
    expect(again).toMatchObject({ ok: true, created: false });
    expect(h.started).toHaveLength(1);
    expect(first.ok && again.ok && first.target.name === again.target.name).toBe(true);
  });

  it('a launch that throws is stopped and removed', async () => {
    const throwing = harness({ startSubSession: async () => { throw new Error('quota exceeded'); } });
    expect(await createPairSubSession(request, throwing.deps)).toMatchObject({ ok: false, reason: 'launch_failed', detail: 'quota exceeded' });
    expect(throwing.stopped).toHaveLength(1);
  });

  it('a session that never becomes ready is stopped and removed: no half-made session is left', async () => {
    const neverReady = harness({ startSubSession: async (sub: { id: string }) => { neverReady.records.set(`deck_sub_${sub.id}`, sonnet(`deck_sub_${sub.id}`, { state: 'starting' as never })); } });
    expect(await createPairSubSession(request, neverReady.deps)).toMatchObject({ ok: false, reason: 'readiness_timeout' });
    expect(neverReady.stopped).toHaveLength(1);
    expect(neverReady.records.size).toBe(1); // only the Brain is left
  });

  it('the cap is checked before anything is launched', async () => {
    const h = harness({ maxPerProject: 1 });
    h.records.set('deck_sub_existing', sonnet('deck_sub_existing', { pairCreatedMetadata: marker() }));
    expect(await createPairSubSession(request, h.deps)).toMatchObject({ ok: false, reason: 'cap_reached' });
    expect(h.started).toHaveLength(0);
  });

  it('the session without a pair (task.autoProvision) is accepted: pairTaskId and role are optional, the source is explicit', async () => {
    const h = harness();
    const result = await createPairSubSession({ ...request, idempotencyKey: 'auto:1', metadata: { createdBy: BRAIN, reason: TASK_PAIR_CREATED_SESSION_REASONS.EXPLICIT, source: 'send_auto_provision' } }, h.deps);
    expect(result).toMatchObject({ ok: true });
    expect(h.started[0]).toMatchObject({ pairCreatedMetadata: { source: 'send_auto_provision', createdBy: BRAIN } });
  });
});

describe('the marker is sticky on the session record', () => {
  it('an incidental rebuild that omits pairCreatedMetadata does not erase it', () => {
    const record = sonnet('deck_sub_sticky', { pairCreatedMetadata: marker({ pairTaskId: 'tsk_sticky' }) });
    upsertSession(record);
    try {
      upsertSession({ ...record, pairCreatedMetadata: undefined, updatedAt: 99 });
      expect(getSession('deck_sub_sticky')?.pairCreatedMetadata).toMatchObject({ autoCreated: true, createdBy: BRAIN, pairTaskId: 'tsk_sticky' });
      expect(listPairCreatedSessions(PROJECT, listSessions()).map((entry) => entry.name)).toContain('deck_sub_sticky');
    } finally { removeSession('deck_sub_sticky'); }
  });
});

describe('pair_create end to end with no pool', () => {
  const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
  const createdNames: string[] = [];
  beforeEach(() => {
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    upsertSession(brainRecord());
    vi.spyOn(taskPairService, 'prepareWorkspace').mockResolvedValue({ ok: true, workspace: undefined });
    let launches = 0;
    setPairSessionCreationDepsForTests({
      createSession: async (request) => {
        launches += 1;
        const name = `deck_sub_pair_auto_e2e_${launches}`;
        const record = sonnet(name, { pairCreatedMetadata: { ...request.metadata, autoCreated: true, source: TASK_PAIR_CREATED_SESSION_SOURCE, createdAt: 1 } as TaskPairCreatedSessionMetadata, label: request.label });
        upsertSession(record);
        createdNames.push(name);
        return { ok: true, target: record, created: true };
      },
      stopSession: async (name) => { removeSession(name); return true; },
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await taskPairService.waitForIdle();
    setPairSessionCreationDepsForTests(undefined);
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    for (const name of [BRAIN, ...createdNames.splice(0)]) removeSession(name);
    for (const candidate of listSessions()) if (candidate.projectName === PROJECT) removeSession(candidate.name);
    if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
    else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
  });

  it('pair_create with only a brief creates a sonnet executor and a different sonnet auditor and reports who and why', async () => {
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => listSessions() } });
    const result = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({ brief: '# do it\n- [ ][ ] 1. do it', title: 'Do it', idempotencyKey: 'e2e-1' });
    expect(result).toMatchObject({ status: 'ok', created: true });
    const taskId = String(result.taskId);
    const pair = getTaskPairStore().getPair(PROJECT, taskId)!.state;
    expect(pair.executor).toBeTruthy();
    expect(pair.auditor).toBeTruthy();
    expect(pair.executor).not.toBe(pair.auditor);
    const selection = result.executionSelection as { executor: { session: string; source: string; reason: string }; auditor: { session: string; source: string } };
    expect(selection.executor.source).toBe(SUPERVISION_EXECUTION_SELECTION_SOURCES.DEFAULT_SAME_VENDOR_SECONDARY);
    expect(selection.executor.reason).toContain('created for this pair');
    expect(selection.executor.reason).toContain(BRAIN);
    expect(getSession(pair.executor!)?.pairCreatedMetadata).toMatchObject({ autoCreated: true, createdBy: BRAIN, pairTaskId: taskId, role: 'executor' });
    expect(getSession(pair.auditor!)?.pairCreatedMetadata).toMatchObject({ autoCreated: true, pairTaskId: taskId, role: 'auditor' });
  });

  it('an explicit executor with the default auditor creates just the auditor', async () => {
    upsertSession(sonnet('deck_sub_mine'));
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => listSessions() } });
    const result = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({ brief: '- [ ][ ] 1. b', executor: 'deck_sub_mine', idempotencyKey: 'e2e-2' });
    try {
      expect(result).toMatchObject({ status: 'ok' });
      expect(createdNames).toHaveLength(1);
      expect((result.executionSelection as { executor: { source: string } }).executor.source).toBe(SUPERVISION_EXECUTION_SELECTION_SOURCES.EXPLICIT);
    } finally { removeSession('deck_sub_mine'); }
  });

  it('createExecutor / createAuditor create explicitly, and a bad combination persists nothing', async () => {
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => listSessions() } });
    const ok = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({ brief: '- [ ][ ] 1. b', createExecutor: {}, createAuditor: { model: 'sonnet' }, idempotencyKey: 'e2e-3' });
    expect(ok).toMatchObject({ status: 'ok' });
    const bad = await handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({ brief: '- [ ][ ] 1. b', executor: 'deck_sub_x', createExecutor: {}, idempotencyKey: 'e2e-4' });
    expect(bad).toMatchObject({ status: 'error', message: expect.stringContaining('pair_create did nothing') });
    expect(getTaskPairStore().listActivePairs().filter((entry) => entry.state.title !== 'x')).toHaveLength(1);
  });

  it('simultaneous pair_creates do not exceed what the rule needs and share no session', async () => {
    const handlers = createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => listSessions() } });
    const results = await Promise.all([1, 2, 3].map((n) => handlers[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({ brief: `- [ ][ ] ${n}. b${n}`, idempotencyKey: `e2e-par-${n}` })));
    expect(results.every((result) => result.status === 'ok')).toBe(true);
    const pairs = getTaskPairStore().listActivePairs().map((entry) => entry.state);
    const used = pairs.flatMap((entry) => [entry.executor, entry.auditor]).filter(Boolean);
    expect(new Set(used).size).toBe(used.length);
    expect(createdNames.length).toBeLessThanOrEqual(6);
    expect(createdNames.length).toBeGreaterThanOrEqual(used.length);
  });
});

describe('terminology is locked into the contract', () => {
  it('the Brain marker contract and pair_create say a sub-session/sub-agent is an IM.codes sub-session, never a built-in agent', async () => {
    const { buildTaskPairMarkerContract, TASK_PAIR_SUBSESSION_TERMINOLOGY, TASK_PAIR_NATIVE_COLLABORATION_RULE } = await import('../../../shared/task-pair.js');
    const { MEMORY_MCP_TOOL_CONTRACTS } = await import('../../../shared/memory-mcp-contracts.js');
    const contract = buildTaskPairMarkerContract();
    expect(contract).toContain(TASK_PAIR_SUBSESSION_TERMINOLOGY);
    expect(contract).toMatch(/create a sub-session/);
    expect(TASK_PAIR_SUBSESSION_TERMINOLOGY).toMatch(/create a sub-agent/);
    expect(TASK_PAIR_SUBSESSION_TERMINOLOGY).toMatch(/NEVER a provider built-in agent/);
    expect(TASK_PAIR_NATIVE_COLLABORATION_RULE).toContain('read-only research and analysis');
    expect(MEMORY_MCP_TOOL_CONTRACTS[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE].description).toContain('IM.codes sub-sessions');
    expect(contract).toContain('3-tier fallback chain');
    expect(contract).toContain('Brain-identical model fallback');
    expect(contract).not.toContain('never invent a default');
  });
});

describe('configured execution pool auto-expansion, economy pool, diagnostics, and boundaries', () => {
  const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
  const createdNames: string[] = [];
  let launchDelayMs = 0;
  let failOnRole: 'executor' | 'auditor' | undefined;

  const configuredPoolsSnapshot = normalizeSessionSupervisionSnapshot({
    mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
    executionPools: {
      state: 'configured',
      primaryDevelopmentPool: {
        configs: [
          {
            capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:sonnet',
            agentType: 'claude-code-sdk',
            runtimeType: 'transport',
            providerFamily: 'anthropic',
            model: 'sonnet',
            role: 'both',
          },
          {
            capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-6-sol',
            agentType: 'codex-sdk',
            runtimeType: 'transport',
            providerFamily: 'openai',
            model: 'gpt-6-sol',
            role: 'auditor',
          },
        ],
        controls: { leaseMs: 1_800_000, maxSpawned: 30, changeBudget: 200, maxConcurrency: 15, auditHeadroomPerProviderFamily: 1 },
      },
      economyTaskPool: {
        configs: [
          {
            capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:haiku',
            agentType: 'claude-code-sdk',
            runtimeType: 'transport',
            providerFamily: 'anthropic',
            model: 'haiku',
            role: 'both',
          },
        ],
        controls: { leaseMs: 900_000, maxSpawned: 15, changeBudget: 40, maxConcurrency: 15, auditHeadroomPerProviderFamily: 1 },
      },
    },
  });

  function configuredBrain() {
    return brainRecord({
      transportConfig: { supervision: configuredPoolsSnapshot },
    } as Partial<SessionRecord>);
  }

  beforeEach(() => {
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    launchDelayMs = 0;
    failOnRole = undefined;
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    upsertSession(configuredBrain());
    vi.spyOn(taskPairService, 'prepareWorkspace').mockResolvedValue({ ok: true, workspace: undefined });
    let launches = 0;
    setPairSessionCreationDepsForTests({
      createSession: async (request) => {
        if (launchDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, launchDelayMs));
        if (failOnRole === request.metadata.role) {
          return { ok: false, reason: 'launch_failed', detail: `injected-${request.metadata.role}` };
        }
        launches += 1;
        const name = `deck_sub_pair_auto_cfg_${launches}`;
        const record = session(name, {
          parentSession: BRAIN,
          agentType: request.config.agentType,
          providerId: request.config.providerFamily,
          runtimeType: request.config.runtimeType,
          activeModel: request.config.model,
          pairCreatedMetadata: { ...request.metadata, autoCreated: true, source: TASK_PAIR_CREATED_SESSION_SOURCE, createdAt: 1 } as TaskPairCreatedSessionMetadata,
          label: request.label,
        });
        upsertSession(record);
        createdNames.push(name);
        return { ok: true, target: record, created: true, live: true, announced: true };
      },
      stopSession: async (name) => { removeSession(name); return true; },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await taskPairService.waitForIdle();
    setPairSessionCreationDepsForTests(undefined);
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    for (const name of [BRAIN, ...createdNames.splice(0)]) removeSession(name);
    for (const candidate of listSessions()) if (candidate.projectName === PROJECT) removeSession(candidate.name);
    if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
    else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
  });

  const handlers = () => createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => listSessions() } });

  it('0 sub-sessions: immediately auto-creates executor + cross-vendor auditor in parallel, starts working, and emits accurate configured_pool selection reasons', async () => {
    launchDelayMs = 60;
    const startedAt = Date.now();
    const res = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Zero session start',
      brief: '- [ ][ ] 1. Start immediately from 0 sub-sessions',
      idempotencyKey: 'cfg-zero-1',
    });
    const elapsedMs = Date.now() - startedAt;
    expect(res).toMatchObject({ status: 'ok', created: true, state: 'working' });
    // Concurrent launch of 2 sessions takes ~60ms, not >=120ms serial.
    expect(elapsedMs).toBeLessThan(115);

    const pair = getTaskPairStore().getPair(PROJECT, String(res.taskId))!.state;
    expect(pair.executor).toBeTruthy();
    expect(pair.auditor).toBeTruthy();
    expect(pair.executor).not.toBe(pair.auditor);
    expect(getSession(pair.executor!)?.activeModel).toBe('sonnet');
    expect(getSession(pair.auditor!)?.activeModel).toBe('gpt-6-sol');

    const selection = res.executionSelection as {
      executor: { session: string; source: string; reason: string };
      auditor: { session: string; source: string; reason: string };
    };
    expect(selection.executor.source).toBe(SUPERVISION_EXECUTION_SELECTION_SOURCES.CONFIGURED_POOL);
    expect(selection.auditor.source).toBe(SUPERVISION_EXECUTION_SELECTION_SOURCES.CONFIGURED_POOL);
    expect(selection.executor.reason).toContain('configured primary pool');
    expect(selection.executor.reason).not.toContain('no execution pool configured');
    expect(selection.auditor.reason).not.toContain('no execution pool configured');
  });

  it('0 sub-sessions + auditor="none" creates only 1 executor (and respects executionPool="economy")', async () => {
    const res = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Economy unaudited',
      brief: 'Summarize notes',
      auditor: 'none',
      executionPool: 'economy',
      idempotencyKey: 'cfg-econ-none',
    });
    expect(res).toMatchObject({ status: 'ok', created: true, state: 'working' });
    expect(createdNames).toHaveLength(1);
    const pair = getTaskPairStore().getPair(PROJECT, String(res.taskId))!.state;
    expect(pair.auditor).toBe('none');
    expect(pair.executorPool).toBe('economy');
    expect(getSession(pair.executor!)?.activeModel).toBe('haiku');
  });

  it('executionPool="economy" with audited pair creates economy executor + primary cross-vendor auditor', async () => {
    const res = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Economy audited',
      brief: '- [ ][ ] 1. Verify economy executor + primary auditor',
      executionPool: 'economy',
      idempotencyKey: 'cfg-econ-aud',
    });
    expect(res).toMatchObject({ status: 'ok', created: true, state: 'working' });
    const pair = getTaskPairStore().getPair(PROJECT, String(res.taskId))!.state;
    expect(pair.executorPool).toBe('economy');
    expect(getSession(pair.executor!)?.activeModel).toBe('haiku');
    expect(getSession(pair.auditor!)?.activeModel).toBe('gpt-6-sol');
  });

  it('saturated/busy pool & simultaneous pair_create calls auto-expand smoothly beyond 2 sessions without cooldown or maxSpawned blocks', async () => {
    const results = await Promise.all(
      [1, 2, 3, 4].map((n) => handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
        title: `Burst task ${n}`,
        brief: `- [ ][ ] 1. Run burst ${n}`,
        idempotencyKey: `cfg-burst-${n}`,
      })),
    );
    expect(results.every((r) => r.status === 'ok' && r.state === 'working')).toBe(true);
    expect(createdNames).toHaveLength(8);
    const pairs = getTaskPairStore().listActivePairs(PROJECT).map((p) => p.state);
    const allAssigned = pairs.flatMap((p) => [p.executor, p.auditor]).filter(Boolean);
    expect(new Set(allAssigned).size).toBe(8);
  });

  it('single idle auditor + busy executor reuses idle auditor and only creates 1 executor', async () => {
    const busyExec = sonnet('deck_sub_busy_exec', { state: 'running' });
    const idleAud = session('deck_sub_idle_aud', {
      parentSession: BRAIN, agentType: 'codex-sdk', providerId: 'openai', runtimeType: 'transport', activeModel: 'gpt-6-sol',
    });
    upsertSession(busyExec);
    upsertSession(idleAud);
    createdNames.push(busyExec.name, idleAud.name);

    const res = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Reuse idle auditor',
      brief: '- [ ][ ] 1. Reuse idle auditor only',
      idempotencyKey: 'cfg-reuse-aud',
    });
    expect(res).toMatchObject({ status: 'ok', state: 'working' });
    const pair = getTaskPairStore().getPair(PROJECT, String(res.taskId))!.state;
    expect(pair.auditor).toBe(idleAud.name);
    expect(pair.executor).not.toBe(busyExec.name);
    expect(pair.executor).not.toBe(idleAud.name);
    expect(createdNames.filter((n) => n.startsWith('deck_sub_pair_auto_cfg_'))).toHaveLength(1);
  });

  it('explicit createExecutor / createAuditor creates freely and reports source="explicit" without "no execution pool configured"', async () => {
    const res = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Explicit create with pool',
      brief: '- [ ][ ] 1. Explicit create',
      createExecutor: {},
      createAuditor: { model: 'gpt-6-sol' },
      idempotencyKey: 'cfg-explicit-1',
    });
    expect(res).toMatchObject({ status: 'ok', state: 'working' });
    const selection = res.executionSelection as {
      executor: { source: string; reason: string };
      auditor: { source: string; reason: string };
    };
    expect(selection.executor.source).toBe(SUPERVISION_EXECUTION_SELECTION_SOURCES.EXPLICIT);
    expect(selection.auditor.source).toBe(SUPERVISION_EXECUTION_SELECTION_SOURCES.EXPLICIT);
    expect(selection.executor.reason).not.toContain('no execution pool configured');
    expect(selection.auditor.reason).not.toContain('no execution pool configured');
  });

  it('atomic rollback: when concurrent executor + auditor creation fails on one side, the other created session is discarded with zero orphans', async () => {
    failOnRole = 'auditor';
    const res = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Rollback on auditor fail',
      brief: '- [ ][ ] 1. Rollback test',
      idempotencyKey: 'cfg-rollback-1',
    });
    expect(res).toMatchObject({ status: 'error', message: expect.stringContaining('Nothing was created for this pair') });
    expect(getTaskPairStore().listActivePairs(PROJECT)).toHaveLength(0);
    expect(listPairCreatedSessions(PROJECT, listSessions())).toHaveLength(0);
  });

  it('gracefully queues when concurrency cap or project auto-created session cap is reached, without crashing or rejecting', async () => {
    // 1. Concurrency cap reached (maxConcurrency=1 with 1 open pair): queues instead of creating excess sessions
    await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY]({ maxConcurrency: 1 });
    const first = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'First slot',
      brief: '- [ ][ ] 1. Occupy slot',
      idempotencyKey: 'cfg-cap-1',
    });
    expect(first).toMatchObject({ status: 'ok', state: 'working' });
    const beforeCount = createdNames.length;
    const second = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Queued at concurrency cap',
      brief: '- [ ][ ] 1. Wait for slot',
      idempotencyKey: 'cfg-cap-2',
    });
    expect(second).toMatchObject({ status: 'ok', state: 'queued' });
    expect(createdNames.length).toBe(beforeCount);

    // 2. Project auto-created session cap (30) reached with all sessions busy: still queues gracefully without error
    await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY]({ maxConcurrency: 15 });
    for (let i = 0; i < TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT; i += 1) {
      const filler = sonnet(`deck_sub_cap_full_${i}`, {
        state: 'running',
        pairCreatedMetadata: marker({ pairTaskId: `tsk_cap_${i}` }),
      });
      upsertSession(filler);
      createdNames.push(filler.name);
    }
    const third = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Queued at project cap',
      brief: '- [ ][ ] 1. Wait at project cap',
      idempotencyKey: 'cfg-cap-3',
    });
    expect(third).toMatchObject({ status: 'ok', state: 'queued' });
  });

  it('configured pool with dependsOn defers creation while waiting and auto-creates + starts once dependency finishes', async () => {
    const upstream = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Upstream configured',
      brief: '- [ ][ ] 1. Upstream step',
      auditor: 'none',
      idempotencyKey: 'cfg-dep-up',
    });
    expect(upstream).toMatchObject({ status: 'ok', state: 'working' });
    const countBeforeDownstream = createdNames.length;

    const downstream = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Downstream configured',
      brief: '- [ ][ ] 1. Downstream step',
      dependsOn: [String(upstream.taskId)],
      idempotencyKey: 'cfg-dep-down',
    });
    expect(downstream).toMatchObject({ status: 'ok', state: 'queued' });
    expect(createdNames.length).toBe(countBeforeDownstream);

    // Close upstream via pair_close -> scheduler reconciles suspensions & auto-provisions/dispatches downstream
    const depAutomation = new TaskPairAutomation({
      now: () => 1_700_000_000_000,
      importLegacy: () => undefined,
      isBusy: () => false,
      provision: async ({ role, pool }) => {
        const name = `deck_sub_pair_auto_cfg_sched_${createdNames.length + 1}`;
        const model = role === 'auditor' ? 'gpt-6-sol' : (pool === 'economy' ? 'haiku' : 'sonnet');
        const family = model === 'gpt-6-sol' ? 'openai' : 'anthropic';
        const agentType = model === 'gpt-6-sol' ? 'codex-sdk' : 'claude-code-sdk';
        upsertSession(session(name, {
          parentSession: BRAIN, agentType, providerId: family, runtimeType: 'transport', activeModel: model,
        }));
        createdNames.push(name);
        return name;
      },
    });
    taskPairService.setScheduler(depAutomation);
    try {
      await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(upstream.taskId), action: 'done', force: true });
      const upPair = getTaskPairStore().getPair(PROJECT, String(upstream.taskId))!.state;
      if (upPair.executor) upsertSession({ ...getSession(upPair.executor)!, state: 'idle' });
      await depAutomation.reconcileSuspensions();
      await depAutomation.runQueue(PROJECT, BRAIN);
      const downState = getTaskPairStore().getPair(PROJECT, String(downstream.taskId))!.state;
      expect(downState.status).toBe('working');
      expect(downState.executor).toBeTruthy();
      expect(downState.auditor).toBeTruthy();
    } finally {
      taskPairService.setScheduler(undefined);
    }
  });
});

describe('unconfigured pool regression guard: skipped pool config with dependsOn, non-secondary upstream, and full capacity auto-starts without shortfall or #needsUserPoolChoice', () => {
  const createdNames: string[] = [];
  let seq = 0;
  let automation: TaskPairAutomation;

  beforeEach(() => {
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    for (const candidate of listSessions()) if (candidate.projectName === PROJECT) removeSession(candidate.name);
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: async () => undefined });
    upsertSession(brainRecord());
    vi.spyOn(taskPairService, 'prepareWorkspace').mockResolvedValue({ ok: true, workspace: undefined });
    automation = new TaskPairAutomation({
      now: () => 1_700_000_000_000,
      importLegacy: () => undefined,
      isBusy: () => false,
    });
    taskPairService.setScheduler(automation);
    setPairSessionCreationDepsForTests({
      createSession: async (request) => {
        seq += 1;
        const name = `deck_sub_pair_auto_nopool_reg_${seq}`;
        upsertSession(session(name, {
          parentSession: request.parentSessionName,
          agentType: request.config.agentType,
          providerId: request.config.providerFamily,
          runtimeType: request.config.runtimeType,
          activeModel: request.config.model,
          pairCreatedMetadata: {
            autoCreated: true,
            source: TASK_PAIR_CREATED_SESSION_SOURCE,
            createdBy: request.parentSessionName,
            pairTaskId: request.metadata.pairTaskId,
            role: request.metadata.role,
            reason: request.metadata.reason,
            createdAt: 1000,
          },
        }));
        createdNames.push(name);
        return {
          ok: true,
          created: true,
          target: { name, parentSession: request.parentSessionName, projectName: PROJECT, role: 'w1', agentType: request.config.agentType, activeModel: request.config.model } as unknown as SessionRecord,
          announced: true,
        };
      },
      stopSession: async (name) => { removeSession(name); return true; },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await taskPairService.waitForIdle();
    taskPairService.setScheduler(undefined);
    setPairSessionCreationDepsForTests(undefined);
    setTaskPairDeliveryDepsForTests(undefined);
    setTaskPairStoreForTests(undefined);
    for (const name of [...createdNames, BRAIN]) removeSession(name);
    for (const candidate of listSessions()) if (candidate.projectName === PROJECT) removeSession(candidate.name);
    createdNames.length = 0;
    delete process.env.IMCODES_SUPERVISION_ENGINE;
  });

  const handlers = () => createMemoryMcpToolHandlers(caller, { sendDeps: { listSessions: () => listSessions() } });

  it('unconfigured Brain with 0 default sessions and explicit non-secondary upstream allows dependsOn queueing and auto-starts on completion', async () => {
    const upstream = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Upstream explicit flagship',
      brief: '- [ ][ ] 1. Upstream non-secondary work',
      createExecutor: { model: 'opus' },
      auditor: 'none',
      executionPoolHandled: true,
      idempotencyKey: 'nopool-up-1',
    });
    expect(upstream).toMatchObject({ status: 'ok', state: 'working' });
    expect(listDefaultPoolSessions(BRAIN, new Set([BRAIN]))).toHaveLength(0);

    // Downstream omits models and depends on upstream while unconfigured + 0 default sessions exist
    const downstream = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Downstream unconfigured dependent',
      brief: '- [ ][ ] 1. Run after upstream',
      dependsOn: [String(upstream.taskId)],
      executionPoolHandled: true,
      idempotencyKey: 'nopool-down-1',
    });
    expect(downstream).toMatchObject({ status: 'ok', state: 'queued' });
    expect(getTaskPairStore().getPair(PROJECT, String(downstream.taskId))?.state.flags).not.toContain('no_pool_configured');

    await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(upstream.taskId), action: 'done' });
    await automation.reconcileSuspensions();
    await automation.runQueue(PROJECT, BRAIN);
    const downPair = getTaskPairStore().getPair(PROJECT, String(downstream.taskId))!.state;
    expect(downPair.status).toBe('working');
    expect(downPair.flags).not.toContain('no_pool_configured');
    expect(downPair.executor).toBeTruthy();
    expect(downPair.auditor).toBeTruthy();
  });

  it('unconfigured Brain at full concurrency (maxConcurrency=1) queues 2nd pair cleanly and auto-starts when capacity opens', async () => {
    await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_SET_MAX_CONCURRENCY]({ maxConcurrency: 1 });
    const first = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'First unconfigured slot',
      brief: '- [ ][ ] 1. Hold concurrency slot',
      executionPoolHandled: true,
      idempotencyKey: 'nopool-cap-1',
    });
    expect(first).toMatchObject({ status: 'ok', state: 'working' });

    const second = await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CREATE]({
      title: 'Second unconfigured waiting capacity',
      brief: '- [ ][ ] 1. Wait for capacity',
      executionPoolHandled: true,
      idempotencyKey: 'nopool-cap-2',
    });
    expect(second).toMatchObject({ status: 'ok', state: 'queued' });
    const secondBefore = getTaskPairStore().getPair(PROJECT, String(second.taskId))!.state;
    expect(secondBefore.flags).not.toContain('no_pool_configured');

    await handlers()[MEMORY_MCP_TOOL_NAMES.PAIR_CLOSE]({ taskId: String(first.taskId), action: 'done', force: true });
    await automation.runQueue(PROJECT, BRAIN);
    const secondAfter = getTaskPairStore().getPair(PROJECT, String(second.taskId))!.state;
    expect(secondAfter.status).toBe('working');
    expect(secondAfter.executor).toBeTruthy();
    expect(secondAfter.auditor).toBeTruthy();
  });
});
