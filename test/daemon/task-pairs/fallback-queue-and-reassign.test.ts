import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../../src/store/session-store.js';
import { removeSession, upsertSession } from '../../../src/store/session-store.js';
import { TaskPairStore, getTaskPairStore, setTaskPairStoreForTests } from '../../../src/daemon/task-pairs/store.js';
import { setTaskPairDeliveryDepsForTests } from '../../../src/daemon/task-pairs/delivery.js';
import { TaskPairAutomation, TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV } from '../../../src/daemon/task-pairs/scheduler.js';
import {
  isBrainIdenticalSession,
  isSameExecutionConfig,
  listTaskPairCandidates,
} from '../../../src/daemon/task-pairs/pool.js';
import {
  buildCreationCandidateConfigs,
  ensurePairSessions,
  setPairSessionCreationDepsForTests,
} from '../../../src/daemon/task-pairs/session-creation.js';
import {
  buildTransportConfigWithSupervision,
  normalizeSessionSupervisionSnapshot,
  SUPERVISION_MODE,
} from '../../../shared/supervision-config.js';
import {
  buildSupervisionExecutionCapabilityId,
  type SupervisionExecutionConfig,
} from '../../../shared/supervision-execution-pool.js';
import {
  buildTaskPairMarkerContract,
  TASK_PAIR_ENGINE_ENV,
  type TaskPairState,
} from '../../../shared/task-pair.js';
import { putTaskPairFixture } from '../../helpers/task-pair-fixture.js';

const provisionCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const provisionHandler = vi.hoisted(() => ({
  fn: async (_req: Record<string, unknown>): Promise<unknown> => ({ ok: false, reason: 'launch_failed' }),
}));
const createPairCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);
const createPairHandler = vi.hoisted(() => ({
  fn: async (_req: Record<string, unknown>): Promise<unknown> => ({ ok: false, reason: 'launch_failed' }),
}));

vi.mock('../../../src/daemon/supervision-auto-provision.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/daemon/supervision-auto-provision.js')>(
    '../../../src/daemon/supervision-auto-provision.js',
  );
  return {
    ...actual,
    provisionSupervisionTarget: async (req: Record<string, unknown>) => {
      provisionCalls.push(req);
      return provisionHandler.fn(req);
    },
    createPairSubSession: async (req: Record<string, unknown>) => {
      createPairCalls.push(req);
      return createPairHandler.fn(req);
    },
  };
});

const PROJECT = 'fallbackqueueproj';
const BRAIN = `deck_${PROJECT}_brain`;

function makeSession(overrides: Partial<SessionRecord> & Pick<SessionRecord, 'name' | 'role'>): SessionRecord {
  return {
    projectName: PROJECT,
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    projectDir: `/tmp/${PROJECT}`,
    state: 'idle',
    label: overrides.name,
    sessionInstanceId: `inst_${overrides.name}`,
    runtimeEpoch: `ep_${overrides.name}`,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  } as SessionRecord;
}

function makePoolConfig(overrides: Partial<SupervisionExecutionConfig> & Pick<SupervisionExecutionConfig, 'agentType' | 'providerFamily' | 'model'>): SupervisionExecutionConfig {
  const base = {
    runtimeType: 'transport' as const,
    ...overrides,
  };
  return { ...base, capabilityId: buildSupervisionExecutionCapabilityId(base) };
}

describe('Round 2 P0 counterexamples: non-blocking contracts, real queue/reassign 3-tier fallback, idle lower-tier reuse, and ccPresetId fidelity', () => {
  const prevEngineEnv = process.env[TASK_PAIR_ENGINE_ENV];
  const createdSessions: string[] = [];
  let now = 2_000_000;

  beforeEach(() => {
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({
      send: async () => undefined,
      isWorking: () => false,
    });
    provisionCalls.length = 0;
    provisionHandler.fn = async () => ({ ok: false, reason: 'launch_failed' });
    createPairCalls.length = 0;
    createPairHandler.fn = async () => ({ ok: false, reason: 'launch_failed' });
    now = 2_000_000;
    createdSessions.length = 0;
  });

  afterEach(() => {
    setPairSessionCreationDepsForTests(undefined);
    for (const name of createdSessions.splice(0)) removeSession(name);
    if (prevEngineEnv === undefined) delete process.env[TASK_PAIR_ENGINE_ENV];
    else process.env[TASK_PAIR_ENGINE_ENV] = prevEngineEnv;
    vi.restoreAllMocks();
  });

  it('never blocks pair_create in either Dev or Non-Dev contracts when recommendedPresets is empty', () => {
    for (const nonDeveloperMode of [false, true]) {
      const contract = buildTaskPairMarkerContract({ nonDeveloperMode });
      expect(contract).not.toMatch(/explicitly ask the user which executor\/auditor models to configure/i);
      expect(contract).not.toMatch(/wait for confirmation, call execution_pool_set, and only then notify\/proceed/i);
    }
    const devContract = buildTaskPairMarkerContract({ nonDeveloperMode: false });
    expect(devContract).toContain('NO USABLE PRESET');
    expect(devContract).toContain('do NOT block waiting for user confirmation');
    expect(devContract).toContain('configured pool → same-family secondary → Brain-identical model fallback');
    expect(devContract).toContain('auditor="none"');
  });

  it('runs the real TaskPairAutomation queue dequeue path through pool -> secondary -> Brain-identical fallback when pool launch fails', async () => {
    const poolCfg = makePoolConfig({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      model: 'gpt-5.6-sol',
      role: 'both',
    });
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'agy-sdk',
      activeModel: 'gemini-4-hydrogen-high',
      transportConfig: buildTransportConfigWithSupervision(null, normalizeSessionSupervisionSnapshot({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: { configs: [poolCfg], controls: {} },
          economyTaskPool: { configs: [], controls: {} },
        },
      })),
    });
    createdSessions.push(BRAIN);
    upsertSession(brain);

    let seq = 0;
    provisionHandler.fn = async (req) => {
      const explicit = req.requestedExecutionConfig as SupervisionExecutionConfig | undefined;
      if (req.provenance === 'manual_explicit' && explicit?.agentType === 'agy-sdk' && explicit.model === 'gemini-4-hydrogen-high') {
        seq += 1;
        const name = `deck_sub_qfb_${seq}`;
        const rec = makeSession({
          name,
          role: 'worker',
          parentSession: BRAIN,
          agentType: 'agy-sdk',
          activeModel: 'gemini-4-hydrogen-high',
        });
        createdSessions.push(name);
        upsertSession(rec);
        return { ok: true, target: rec, created: true };
      }
      return { ok: false, reason: 'launch_failed', detail: 'pool unavailable' };
    };

    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_queue_fb_1',
      brain: BRAIN,
      status: 'queued',
      flags: [],
      flagSides: {},
      round: 0,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 0,
      brief: '- [ ][ ] 1. Test queue fallback',
      workspaceKind: 'none',
      createdAt: now,
      updatedAt: now,
    } satisfies TaskPairState);

    const automation = new TaskPairAutomation({
      now: () => now,
      isBusy: () => false,
      isRateLimited: () => false,
      isCapacityLimited: () => false,
      send: async () => undefined,
      // No pre-existing idle sessions -> forces real #provision() path.
      pick: () => undefined,
    });

    await automation.runQueue(PROJECT, BRAIN);

    const after = getTaskPairStore().getPair(PROJECT, 'tsk_queue_fb_1')!.state;
    expect(after.executor).toBeTruthy();
    expect(after.auditor).toBeTruthy();
    expect(after.executor).not.toBe(after.auditor);
    // Pool entry was attempted first, then fallback used manual_explicit + Brain-identical config.
    expect(provisionCalls.some((c) => c.requestedCapabilityId === poolCfg.capabilityId)).toBe(true);
    expect(
      provisionCalls.filter((c) => (
        c.provenance === 'manual_explicit'
        && (c.requestedExecutionConfig as SupervisionExecutionConfig | undefined)?.model === 'gemini-4-hydrogen-high'
      )),
    ).toHaveLength(2);
  });

  it('provisions a Brain-identical fallback session during no-pool replaceAuditor when no idle candidate exists', async () => {
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'agy-sdk',
      activeModel: 'gemini-4-hydrogen-high',
    });
    const exec = makeSession({
      name: `deck_sub_${PROJECT}_exec`,
      role: 'worker',
      parentSession: BRAIN,
      agentType: 'agy-sdk',
      activeModel: 'gemini-4-hydrogen-high',
    });
    createdSessions.push(BRAIN, exec.name);
    upsertSession(brain);
    upsertSession(exec);

    const newAud = makeSession({
      name: `deck_sub_${PROJECT}_aud_fb`,
      role: 'worker',
      parentSession: BRAIN,
      agentType: 'agy-sdk',
      activeModel: 'gemini-4-hydrogen-high',
      providerResumeId: 'resume_aud_fb',
    });
    provisionHandler.fn = async (req) => {
      const explicit = req.requestedExecutionConfig as SupervisionExecutionConfig | undefined;
      if (req.provenance === 'manual_explicit' && explicit?.agentType === 'agy-sdk' && explicit.model === 'gemini-4-hydrogen-high') {
        createdSessions.push(newAud.name);
        upsertSession(newAud);
        return { ok: true, target: newAud, created: true };
      }
      return { ok: false, reason: 'launch_failed' };
    };

    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_replace_no_pool',
      brain: BRAIN,
      executor: exec.name,
      status: 'in_audit',
      flags: [],
      flagSides: {},
      round: 1,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 1,
      brief: '- [ ][ ] 1. Test no-pool replaceAuditor',
      workspaceKind: 'none',
      createdAt: now,
      updatedAt: now,
    } satisfies TaskPairState);

    const automation = new TaskPairAutomation({
      now: () => now,
      isBusy: () => false,
      isRateLimited: () => false,
      isCapacityLimited: () => false,
      send: async () => undefined,
      pick: () => undefined,
    });

    const replaced = await automation.replaceAuditor(PROJECT, 'tsk_replace_no_pool', 'no auditor');
    expect(replaced).toBe(true);
    expect(getTaskPairStore().getPair(PROJECT, 'tsk_replace_no_pool')!.state.auditor).toBe(newAud.name);
    expect(provisionCalls).toHaveLength(2);
    expect(provisionCalls[0]).toMatchObject({
      provenance: 'manual_explicit',
      requestedExecutionConfig: expect.objectContaining({
        agentType: 'agy-sdk',
        model: 'gemini-helium-high',
      }),
    });
    expect(provisionCalls[1]).toMatchObject({
      provenance: 'manual_explicit',
      requestedExecutionConfig: expect.objectContaining({
        agentType: 'agy-sdk',
        model: 'gemini-4-hydrogen-high',
      }),
    });
  });

  it('reuses idle lower-tier Brain-identical sessions when configured pool members are unavailable while never bypassing pool role restrictions', () => {
    const poolExecCfg = makePoolConfig({
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      model: 'gpt-5.6-sol',
      role: 'executor',
    });
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'agy-sdk',
      activeModel: 'gemini-4-hydrogen-high',
      transportConfig: buildTransportConfigWithSupervision(null, normalizeSessionSupervisionSnapshot({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: { configs: [poolExecCfg], controls: {} },
          economyTaskPool: { configs: [], controls: {} },
        },
      })),
    });
    const poolExecOnly = makeSession({
      name: `deck_sub_${PROJECT}_pool_exec`,
      role: 'worker',
      parentSession: BRAIN,
      agentType: 'codex-sdk',
      providerId: 'openai',
      activeModel: 'gpt-5.6-sol',
    });
    const nonPoolBrainSame = makeSession({
      name: `deck_sub_${PROJECT}_brain_same`,
      role: 'worker',
      parentSession: BRAIN,
      agentType: 'agy-sdk',
      activeModel: 'gemini-4-hydrogen-high',
      providerResumeId: 'resume_brain_same',
    });
    const all = [brain, poolExecOnly, nonPoolBrainSame];
    const deps = {
      listSessions: () => all,
      getSession: (name: string) => all.find((s) => s.name === name),
      hasPendingMessages: () => false,
      isWorking: () => false,
    };

    // Executor: Tier 0 pool session ranks ahead of Tier 2 non-pool Brain-identical session.
    const execRanked = listTaskPairCandidates({
      brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set([BRAIN]),
    }, deps);
    expect(execRanked.map((s) => s.name)).toEqual([poolExecOnly.name, nonPoolBrainSame.name]);

    // When Tier 0 pool session is busy/excluded, Tier 2 idle non-pool Brain-identical session is reused.
    const execFallback = listTaskPairCandidates({
      brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set([BRAIN, poolExecOnly.name]),
    }, deps);
    expect(execFallback.map((s) => s.name)).toEqual([nonPoolBrainSame.name]);

    // Auditor: pool member restricted to role='executor' stays excluded; non-pool Brain-identical session is allowed.
    const audRanked = listTaskPairCandidates({
      brain: BRAIN, role: 'auditor', pool: 'primary', exclude: new Set([BRAIN]),
    }, deps);
    expect(audRanked.map((s) => s.name)).toEqual([nonPoolBrainSame.name]);
  });

  it('distinguishes ccPresetId in isBrainIdenticalSession, candidate dedup, and fallback provisioning', async () => {
    const poolWrongPresetCfg = makePoolConfig({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      model: 'claude-sonnet-4-6',
      ccPresetId: 'preset-b',
      role: 'both',
    });
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      activeModel: 'claude-sonnet-4-6',
      ccPreset: 'preset-a',
      transportConfig: buildTransportConfigWithSupervision(null, normalizeSessionSupervisionSnapshot({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: { configs: [poolWrongPresetCfg], controls: {} },
          economyTaskPool: { configs: [], controls: {} },
        },
      })),
    });
    const rightPresetSub = makeSession({
      name: `deck_sub_${PROJECT}_preset_a`,
      role: 'worker',
      parentSession: BRAIN,
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      activeModel: 'claude-sonnet-4-6',
      ccPreset: 'preset-a',
    });
    const wrongPresetSub = makeSession({
      name: `deck_sub_${PROJECT}_preset_b`,
      role: 'worker',
      parentSession: BRAIN,
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      activeModel: 'claude-sonnet-4-6',
      ccPreset: 'preset-b',
    });
    expect(isBrainIdenticalSession(brain, rightPresetSub)).toBe(true);
    expect(isBrainIdenticalSession(brain, wrongPresetSub)).toBe(false);
    expect(isSameExecutionConfig(
      { agentType: 'claude-code-sdk', model: 'claude-sonnet-4-6', ccPresetId: 'preset-a' },
      { agentType: 'claude-code-sdk', model: 'claude-sonnet-4-6', ccPresetId: 'preset-b' },
    )).toBe(false);

    // Dedup keeps BOTH same-model entries because ccPresetId differs.
    const built = buildCreationCandidateConfigs(brain, undefined, { role: 'executor', pool: 'primary' });
    expect(built.ok).toBe(true);
    if (built.ok) {
      const presets = built.candidates
        .filter((c) => c.config.agentType === 'claude-code-sdk' && c.config.model === 'claude-sonnet-4-6')
        .map((c) => c.config.ccPresetId);
      expect(presets).toContain('preset-b');
      expect(presets).toContain('preset-a');
    }

    // ensurePairSessions tries preset-b (pool), fails launch, and falls through to Brain's exact preset-a.
    const attempts: Array<{ role: string; model: string; ccPresetId?: string }> = [];
    let seq = 0;
    const ensured = await ensurePairSessions({
      project: PROJECT,
      brain: BRAIN,
      taskId: 'tsk_preset_fallback',
      brief: '- [ ][ ] 1. Test ccPresetId fallback',
    } as never, {
      listSessions: () => [brain],
      getSession: (name) => (name === BRAIN ? brain : undefined),
      createSession: async (req) => {
        attempts.push({ role: req.metadata.role, model: req.config.model, ccPresetId: req.config.ccPresetId });
        if (req.config.ccPresetId !== 'preset-a') {
          return { ok: false, reason: 'launch_failed', detail: 'preset-b down' };
        }
        seq += 1;
        return {
          ok: true,
          target: makeSession({
            name: `deck_sub_preset_ok_${seq}`,
            role: 'worker',
            parentSession: BRAIN,
            agentType: req.config.agentType,
            activeModel: req.config.model,
            ccPreset: req.config.ccPresetId,
          }),
          created: true,
          live: true,
          announced: true,
        };
      },
      stopSession: async () => true,
    });
    expect(ensured.ok).toBe(true);
    expect(attempts.some((a) => a.ccPresetId === 'preset-b')).toBe(true);
    expect(attempts.filter((a) => a.ccPresetId === 'preset-a')).toHaveLength(2);
  });

  it('never bypasses configured pool role or pool restrictions via secondary or Brain-identical fallback in buildCreationCandidateConfigs', () => {
    const brainPoolEntry = makePoolConfig({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      model: 'claude-sonnet-4-6',
      role: 'executor',
    });
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      activeModel: 'claude-sonnet-4-6',
      transportConfig: buildTransportConfigWithSupervision(null, normalizeSessionSupervisionSnapshot({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: { configs: [brainPoolEntry], controls: {} },
          economyTaskPool: { configs: [], controls: {} },
        },
      })),
    });

    // For auditor role, the Brain's own model (also matches secondary 'sonnet') is registered as executor-only -> MUST be excluded!
    const audBuilt = buildCreationCandidateConfigs(brain, undefined, { role: 'auditor', pool: 'primary' });
    expect(audBuilt.ok).toBe(false);

    // Same model registered only in economy pool must NOT leak into primary executor fallback.
    const economyBrain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      activeModel: 'claude-sonnet-4-6',
      transportConfig: buildTransportConfigWithSupervision(null, normalizeSessionSupervisionSnapshot({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: { configs: [], controls: {} },
          economyTaskPool: { configs: [{ ...brainPoolEntry, role: 'both' }], controls: {} },
        },
      })),
    });
    const primaryExecBuilt = buildCreationCandidateConfigs(economyBrain, undefined, { role: 'executor', pool: 'primary' });
    expect(primaryExecBuilt.ok).toBe(false);

    // Explicit named model still overrides pool restrictions.
    const explicitBuilt = buildCreationCandidateConfigs(brain, { model: 'claude-sonnet-4-6' }, { role: 'auditor', pool: 'primary' });
    expect(explicitBuilt.ok).toBe(true);
  });

  it('advances past a hung candidate readiness timeout to the Brain-identical fallback on the same queue dispatch without overlapping calls', async () => {
    const prevTimeout = process.env[TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV];
    process.env[TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV] = '40';
    try {
      const brain = makeSession({
        name: BRAIN,
        role: 'brain',
        agentType: 'agy-sdk',
        activeModel: 'gemini-4-hydrogen-high',
      });
      createdSessions.push(BRAIN);
      upsertSession(brain);

      let seq = 0;
      provisionHandler.fn = async (req) => {
        const explicit = req.requestedExecutionConfig as SupervisionExecutionConfig | undefined;
        if (explicit?.model === 'gemini-helium-high') {
          // Hang past per-candidate timeout to simulate readiness_timeout.
          return new Promise(() => undefined);
        }
        if (explicit?.model === 'gemini-4-hydrogen-high') {
          seq += 1;
          const name = `deck_sub_qto_${seq}`;
          const rec = makeSession({
            name,
            role: 'worker',
            parentSession: BRAIN,
            agentType: 'agy-sdk',
            activeModel: 'gemini-4-hydrogen-high',
            providerResumeId: `res_qto_${seq}`,
          });
          createdSessions.push(name);
          upsertSession(rec);
          return { ok: true, target: rec, created: true };
        }
        return { ok: false, reason: 'launch_failed' };
      };

      putTaskPairFixture(getTaskPairStore(), PROJECT, {
        taskId: 'tsk_queue_timeout_fb',
        brain: BRAIN,
        status: 'queued',
        flags: [],
        flagSides: {},
        round: 0,
        blocking: ['P0'],
        previousAuditors: [],
        capCounts: {},
        capRound: 0,
        brief: '- [ ][ ] 1. Test per-candidate timeout fallback',
        workspaceKind: 'none',
        createdAt: now,
        updatedAt: now,
      } satisfies TaskPairState);

      const automation = new TaskPairAutomation({
        now: () => now,
        isBusy: () => false,
        isRateLimited: () => false,
        isCapacityLimited: () => false,
        send: async () => undefined,
        pick: () => undefined,
      });

      // Trigger two overlapping runQueue calls; single-flight keeps attempts deduplicated.
      await Promise.all([
        automation.runQueue(PROJECT, BRAIN),
        automation.runQueue(PROJECT, BRAIN),
      ]);

      const after = getTaskPairStore().getPair(PROJECT, 'tsk_queue_timeout_fb')!.state;
      expect(after.executor).toBeTruthy();
      expect(after.auditor).toBeTruthy();
      expect(after.executor).not.toBe(after.auditor);
      expect(provisionCalls.filter((c) => (c.requestedExecutionConfig as SupervisionExecutionConfig | undefined)?.model === 'gemini-helium-high')).toHaveLength(2);
      expect(provisionCalls.filter((c) => (c.requestedExecutionConfig as SupervisionExecutionConfig | undefined)?.model === 'gemini-4-hydrogen-high')).toHaveLength(2);
    } finally {
      if (prevTimeout === undefined) delete process.env[TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV];
      else process.env[TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV] = prevTimeout;
    }
  });

  it('creates a runtimeType=process Brain-identical fallback through createPairSubSession during queue dispatch when transport secondary fails', async () => {
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      activeModel: 'claude-opus-4-6',
    });
    createdSessions.push(BRAIN);
    upsertSession(brain);

    let seq = 0;
    provisionHandler.fn = async () => ({ ok: false, reason: 'launch_failed', detail: 'no transport secondary' });
    createPairHandler.fn = async (req) => {
      const cfg = req.config as SupervisionExecutionConfig;
      if (cfg.runtimeType !== 'process' || cfg.agentType !== 'claude-code') {
        return { ok: false, reason: 'launch_failed' };
      }
      seq += 1;
      const name = `deck_sub_proc_fb_${seq}`;
      const rec = makeSession({
        name,
        role: 'worker',
        parentSession: BRAIN,
        agentType: cfg.agentType,
        runtimeType: 'process',
        activeModel: cfg.model,
      });
      createdSessions.push(name);
      upsertSession(rec);
      return { ok: true, target: rec, created: true, live: true, announced: true };
    };

    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_queue_proc_fb',
      brain: BRAIN,
      status: 'queued',
      flags: [],
      flagSides: {},
      round: 0,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 0,
      brief: '- [ ][ ] 1. Test process fallback',
      workspaceKind: 'none',
      createdAt: now,
      updatedAt: now,
    } satisfies TaskPairState);

    const automation = new TaskPairAutomation({
      now: () => now,
      isBusy: () => false,
      isRateLimited: () => false,
      isCapacityLimited: () => false,
      send: async () => undefined,
      pick: () => undefined,
    });

    await automation.runQueue(PROJECT, BRAIN);

    const after = getTaskPairStore().getPair(PROJECT, 'tsk_queue_proc_fb')!.state;
    expect(after.executor).toBeTruthy();
    expect(after.auditor).toBeTruthy();
    expect(after.executor).not.toBe(after.auditor);
    expect(createPairCalls).toHaveLength(2);
    expect((createPairCalls[0]!.config as SupervisionExecutionConfig)).toMatchObject({
      runtimeType: 'process',
      agentType: 'claude-code',
      model: 'claude-opus-4-6',
    });
  });
});
