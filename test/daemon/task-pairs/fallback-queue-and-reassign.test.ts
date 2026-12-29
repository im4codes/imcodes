import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../../src/store/session-store.js';
import { removeSession, upsertSession, getSession, listSessions } from '../../../src/store/session-store.js';
import { TaskPairStore, getTaskPairStore, setTaskPairStoreForTests } from '../../../src/daemon/task-pairs/store.js';
import { setTaskPairDeliveryDepsForTests } from '../../../src/daemon/task-pairs/delivery.js';
import { taskPairService } from '../../../src/daemon/task-pairs/service.js';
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

const stopSubSessionCalls = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/daemon/subsession-manager.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/daemon/subsession-manager.js')>(
    '../../../src/daemon/subsession-manager.js',
  );
  return {
    ...actual,
    stopSubSession: async (name: string) => {
      stopSubSessionCalls.push(name);
      removeSession(name);
      return { ok: true, closed: [name], failed: [] };
    },
  };
});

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
    stopSubSessionCalls.length = 0;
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

    // Executor: when an idle Tier 0 pool session exists, Tier 2 non-pool fallback sessions are NOT returned.
    const execRanked = listTaskPairCandidates({
      brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set([BRAIN]),
    }, deps);
    expect(execRanked.map((s) => s.name)).toEqual([poolExecOnly.name]);

    // When Tier 0 pool session is busy/excluded, Tier 2 idle non-pool Brain-identical session is reused.
    const execFallback = listTaskPairCandidates({
      brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set([BRAIN, poolExecOnly.name]),
    }, deps);
    expect(execFallback.map((s) => s.name)).toEqual([nonPoolBrainSame.name]);

    // Explicit requestedModel bypasses Tier 0 filtering and selects matching model directly.
    const namedModel = listTaskPairCandidates({
      brain: BRAIN, role: 'executor', pool: 'primary', requestedModel: 'gemini-4-hydrogen-high', exclude: new Set([BRAIN]),
    }, deps);
    expect(namedModel.map((s) => s.name)).toEqual([nonPoolBrainSame.name]);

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

  it('aborts and cleans up late-succeeding created candidates after timeout (never reused ones), leaving exactly two participants', async () => {
    const prevTimeout = process.env[TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV];
    process.env[TASK_PAIR_QUEUE_OPERATION_TIMEOUT_ENV] = '40';
    try {
      const brain = makeSession({
        name: BRAIN,
        role: 'brain',
        agentType: 'agy-sdk',
        activeModel: 'gemini-4-hydrogen-high',
      });
      const reusedIdle = makeSession({
        name: `deck_sub_reused_keep`,
        role: 'worker',
        parentSession: BRAIN,
        agentType: 'agy-sdk',
        activeModel: 'gemini-helium-high',
        providerResumeId: 'res_reused_keep',
      });
      createdSessions.push(BRAIN, reusedIdle.name);
      upsertSession(brain);
      upsertSession(reusedIdle);

      const releaseLate: Array<() => void> = [];
      const seenSignals: Array<AbortSignal | undefined> = [];
      let lateSeq = 0;
      let seq = 0;
      provisionHandler.fn = async (req) => {
        const explicit = req.requestedExecutionConfig as SupervisionExecutionConfig | undefined;
        if (explicit?.model === 'gemini-helium-high') {
          seenSignals.push(req.signal as AbortSignal | undefined);
          const attemptNo = ++lateSeq;
          return new Promise((resolve) => {
            releaseLate.push(() => {
              if (attemptNo === 1) {
                // First late attempt spawned a brand-new session -> MUST be cleaned up!
                const lateName = 'deck_sub_late_created_1';
                const lateRec = makeSession({
                  name: lateName,
                  role: 'worker',
                  parentSession: BRAIN,
                  agentType: 'agy-sdk',
                  activeModel: 'gemini-helium-high',
                  providerResumeId: 'res_late_1',
                });
                createdSessions.push(lateName);
                upsertSession(lateRec);
                resolve({ ok: true, target: getSession(lateName)!, created: true, evidence: { origin: 'spawned' } });
              } else {
                // Second late attempt reused an existing session -> MUST NOT be stopped or removed!
                resolve({ ok: true, target: reusedIdle, created: false, evidence: { origin: 'reused' } });
              }
            });
          });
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
          return { ok: true, target: rec, created: true, evidence: { origin: 'spawned' } };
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
        // Force provision path even with reusedIdle present.
        pickCandidate: () => undefined,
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
      expect(seenSignals).toHaveLength(2);
      expect(seenSignals.every((s) => s?.aborted === true)).toBe(true);

      // Now release BOTH late-succeeding promises AFTER the pair is already assigned!
      for (const release of releaseLate) release();
      await vi.waitFor(() => {
        expect(stopSubSessionCalls).toEqual(['deck_sub_late_created_1']);
      }, { timeout: 2_000, interval: 10 });

      // Newly created late session was cleaned up; reused session was untouched.
      expect(getSession('deck_sub_late_created_1')).toBeUndefined();
      expect(getSession(reusedIdle.name)).toBeTruthy();
      // Only the 2 assigned fallback participants (+ the pre-existing reused fixture) remain.
      const remainingCreated = listSessions().filter((s) => s.parentSession === BRAIN && s.name !== reusedIdle.name);
      expect(remainingCreated.map((s) => s.name).sort()).toEqual([after.executor!, after.auditor!].sort());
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

  it('aborts the real createPairSubSession and provisionSupervisionTarget readiness poll immediately when signal fires and discards newly created session', async () => {
    const actualAutoProvision = await vi.importActual<typeof import('../../../src/daemon/supervision-auto-provision.js')>(
      '../../../src/daemon/supervision-auto-provision.js',
    );
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'claude-code',
      runtimeType: 'process',
      activeModel: 'claude-opus-4-6',
    });
    const records = new Map<string, SessionRecord>([[brain.name, brain]]);
    const stopped: string[] = [];
    const controller = new AbortController();

    const procResult = await actualAutoProvision.createPairSubSession({
      parentSessionName: brain.name,
      config: makePoolConfig({
        agentType: 'claude-code',
        providerFamily: 'anthropic',
        runtimeType: 'process',
        model: 'claude-opus-4-6',
      }),
      label: 'Executor',
      idempotencyKey: 'abort-proc-1',
      signal: controller.signal,
      metadata: {
        createdBy: brain.name,
        pairTaskId: 'tsk_abort_proc',
        role: 'executor',
        reason: 'default',
      },
    }, {
      now: () => now,
      listSessions: () => [...records.values()],
      getSession: (name) => records.get(name),
      startSubSession: async (sub) => {
        records.set(`deck_sub_${sub.id}`, makeSession({
          name: `deck_sub_${sub.id}`,
          role: 'worker',
          parentSession: brain.name,
          agentType: sub.type,
          runtimeType: 'process',
          state: 'starting' as never,
          activeModel: sub.requestedModel,
          sessionInstanceId: `inst_abort_${sub.id}`,
        }));
        controller.abort();
      },
      stopSubSession: async (name) => {
        stopped.push(name);
        records.delete(name);
        return true;
      },
      hasRuntime: () => false,
      wait: async () => undefined,
      readyTimeoutMs: 15_000,
      maxPerProject: 30,
    });
    expect(procResult).toMatchObject({ ok: false, reason: 'readiness_timeout' });
    expect(stopped).toHaveLength(1);
    expect(records.size).toBe(1);
  });

  it('preserves newly-created process and transport sessions on abort when already assigned to another open pair or instance changed, and excludes sessions during teardown', async () => {
    const actualAutoProvision = await vi.importActual<typeof import('../../../src/daemon/supervision-auto-provision.js')>(
      '../../../src/daemon/supervision-auto-provision.js',
    );
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      providerId: 'anthropic',
      activeModel: 'claude-sonnet-4-6',
    });

    // 1) Real createPairSubSession (process): assigned to another open working pair during wait -> MUST NOT be stopped!
    const procRecords = new Map<string, SessionRecord>([[brain.name, brain]]);
    const procStopped: string[] = [];
    const procController = new AbortController();
    let adoptedProcName = '';
    const procAssignedResult = await actualAutoProvision.createPairSubSession({
      parentSessionName: brain.name,
      config: makePoolConfig({
        agentType: 'claude-code',
        providerFamily: 'anthropic',
        runtimeType: 'process',
        model: 'claude-opus-4-6',
      }),
      label: 'Executor',
      idempotencyKey: 'abort-proc-assigned',
      signal: procController.signal,
      metadata: {
        createdBy: brain.name,
        pairTaskId: 'tsk_abort_proc_src',
        role: 'executor',
        reason: 'default',
      },
    }, {
      now: () => now,
      listSessions: () => [...procRecords.values()],
      getSession: (name) => procRecords.get(name),
      startSubSession: async (sub) => {
        adoptedProcName = `deck_sub_${sub.id}`;
        procRecords.set(adoptedProcName, makeSession({
          name: adoptedProcName,
          role: 'worker',
          parentSession: brain.name,
          agentType: sub.type,
          runtimeType: 'process',
          state: 'starting' as never,
          activeModel: sub.requestedModel,
          sessionInstanceId: 'inst_proc_adopted',
        }));
      },
      wait: async () => {
        // Another pair claims the session before abort fires.
        putTaskPairFixture(getTaskPairStore(), PROJECT, {
          taskId: 'tsk_other_owner_proc',
          brain: BRAIN,
          executor: adoptedProcName,
          status: 'working',
          flags: [],
          flagSides: {},
          round: 0,
          blocking: ['P0'],
          previousAuditors: [],
          capCounts: {},
          capRound: 0,
          createdAt: now,
          updatedAt: now,
        } satisfies TaskPairState);
        expect(getTaskPairStore().findOpenPairParticipantConflict(adoptedProcName)).toBeTruthy();
        procController.abort();
      },
      stopSubSession: async (name) => {
        procStopped.push(name);
        procRecords.delete(name);
        return true;
      },
      hasRuntime: () => false,
      readyTimeoutMs: 15_000,
      maxPerProject: 30,
    });
    expect(procAssignedResult).toMatchObject({ ok: false, reason: 'readiness_timeout' });
    expect(procStopped).toEqual([]);
    expect(procRecords.has(adoptedProcName)).toBe(true);

    // 2) Real createPairSubSession (process): instance id replaced before abort -> MUST NOT be stopped!
    const instRecords = new Map<string, SessionRecord>([[brain.name, brain]]);
    const instStopped: string[] = [];
    const instController = new AbortController();
    let replacedName = '';
    const instResult = await actualAutoProvision.createPairSubSession({
      parentSessionName: brain.name,
      config: makePoolConfig({
        agentType: 'claude-code',
        providerFamily: 'anthropic',
        runtimeType: 'process',
        model: 'claude-opus-4-6',
      }),
      label: 'Executor',
      idempotencyKey: 'abort-proc-instance-changed',
      signal: instController.signal,
      metadata: {
        createdBy: brain.name,
        pairTaskId: 'tsk_abort_inst_src',
        role: 'executor',
        reason: 'default',
      },
    }, {
      now: () => now,
      listSessions: () => [...instRecords.values()],
      getSession: (name) => instRecords.get(name),
      startSubSession: async (sub) => {
        replacedName = `deck_sub_${sub.id}`;
        instRecords.set(replacedName, makeSession({
          name: replacedName,
          role: 'worker',
          parentSession: brain.name,
          agentType: sub.type,
          runtimeType: 'process',
          state: 'starting' as never,
          activeModel: sub.requestedModel,
          sessionInstanceId: 'inst_original',
        }));
      },
      wait: async () => {
        const cur = instRecords.get(replacedName)!;
        instRecords.set(replacedName, { ...cur, sessionInstanceId: 'inst_replaced' });
        instController.abort();
      },
      stopSubSession: async (name) => {
        instStopped.push(name);
        instRecords.delete(name);
        return true;
      },
      hasRuntime: () => false,
      readyTimeoutMs: 15_000,
      maxPerProject: 30,
    });
    expect(instResult).toMatchObject({ ok: false, reason: 'readiness_timeout' });
    expect(instStopped).toEqual([]);
    expect(instRecords.has(replacedName)).toBe(true);

    // 3) Real provisionSupervisionTarget (transport): unassigned -> discarded; assigned -> preserved!
    const tCfg = makePoolConfig({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-sonnet-4-6',
      role: 'both',
    });
    for (const assignOtherPair of [false, true]) {
      const tRecords = new Map<string, SessionRecord>([[brain.name, brain]]);
      const tStopped: string[] = [];
      const tController = new AbortController();
      let tCreatedName = '';
      const tResult = await actualAutoProvision.provisionSupervisionTarget({
        parentSessionName: brain.name,
        pool: 'primary',
        provenance: 'manual_explicit',
        requestedExecutionConfig: tCfg,
        pairTaskId: assignOtherPair ? 'tsk_t_assigned' : 'tsk_t_unassigned',
        idempotencyKey: assignOtherPair ? 'abort-t-assigned' : 'abort-t-unassigned',
        taskPairOnDemand: true,
        signal: tController.signal,
      }, {
        now: () => now,
        listSessions: () => [...tRecords.values()],
        getSession: (name) => tRecords.get(name),
        startSubSession: async (sub) => {
          tCreatedName = `deck_sub_${sub.id}`;
          tRecords.set(tCreatedName, makeSession({
            name: tCreatedName,
            role: 'worker',
            parentSession: brain.name,
            agentType: sub.type,
            providerId: 'anthropic',
            runtimeType: 'transport',
            state: 'starting' as never,
            activeModel: sub.requestedModel,
            sessionInstanceId: `inst_t_${assignOtherPair ? 'assigned' : 'free'}`,
          }));
        },
        wait: async () => {
          if (assignOtherPair) {
            putTaskPairFixture(getTaskPairStore(), PROJECT, {
              taskId: 'tsk_other_owner_transport',
              brain: BRAIN,
              auditor: tCreatedName,
              status: 'in_audit',
              flags: [],
              flagSides: {},
              round: 1,
              blocking: ['P0'],
              previousAuditors: [],
              capCounts: {},
              capRound: 1,
              createdAt: now,
              updatedAt: now,
            } satisfies TaskPairState);
          }
          tController.abort();
        },
        stopSubSession: async (name) => {
          tStopped.push(name);
          tRecords.delete(name);
          return true;
        },
        hasActiveSupervisionLease: () => false,
        countActiveSupervisionAssignments: () => 0,
        readyTimeoutMs: 15_000,
        cooldownMs: 0,
        idleReapMs: 60_000,
      });
      expect(tResult).toMatchObject({ ok: false, reason: 'readiness_timeout' });
      if (assignOtherPair) {
        expect(tStopped).toEqual([]);
        expect(tRecords.has(tCreatedName)).toBe(true);
      } else {
        expect(tStopped).toEqual([tCreatedName]);
        expect(tRecords.has(tCreatedName)).toBe(false);
      }
    }

    // 4) Sessions actively inside discard teardown are excluded from listTaskPairCandidates.
    const idleSub = makeSession({
      name: `deck_sub_${PROJECT}_teardown`,
      role: 'worker',
      parentSession: brain.name,
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      runtimeType: 'transport',
      activeModel: 'claude-sonnet-4-6',
    });
    const allWithSub = [brain, idleSub];
    let releaseStop!: () => void;
    const stopPromise = actualAutoProvision.discardCreatedSessionIfUnassigned(idleSub.name, {
      getSession: (name) => allWithSub.find((s) => s.name === name),
      stopSubSession: () => new Promise<void>((resolve) => { releaseStop = resolve; }),
    });
    await vi.waitFor(() => expect(actualAutoProvision.isSessionBeingDiscarded(idleSub.name)).toBe(true));
    const whileDiscarding = listTaskPairCandidates({
      brain: brain.name,
      role: 'executor',
      pool: 'primary',
      exclude: new Set([brain.name]),
    }, {
      listSessions: () => allWithSub,
      getSession: (name) => allWithSub.find((s) => s.name === name),
      hasPendingMessages: () => false,
      isWorking: () => false,
    });
    expect(whileDiscarding).toEqual([]);
    releaseStop();
    expect(await stopPromise).toBe(true);
    expect(actualAutoProvision.isSessionBeingDiscarded(idleSub.name)).toBe(false);
  });

  it('blocks backup provisionSupervisionTarget reuse, explicit REASSIGN/DISPATCH bindings, and post-prepareWorkspace queue dispatch while a session is being discarded', async () => {
    const actualAutoProvision = await vi.importActual<typeof import('../../../src/daemon/supervision-auto-provision.js')>(
      '../../../src/daemon/supervision-auto-provision.js',
    );
    const brain = makeSession({
      name: BRAIN,
      role: 'brain',
      agentType: 'claude-code-sdk',
      runtimeType: 'transport',
      providerId: 'anthropic',
      activeModel: 'claude-sonnet-4-6',
    });
    const idleSub = makeSession({
      name: `deck_sub_${PROJECT}_discard_race`,
      role: 'worker',
      parentSession: brain.name,
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      runtimeType: 'transport',
      activeModel: 'claude-sonnet-4-6',
    });
    const otherSub = makeSession({
      name: `deck_sub_${PROJECT}_other_exec`,
      role: 'worker',
      parentSession: brain.name,
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      runtimeType: 'transport',
      activeModel: 'claude-sonnet-4-6',
    });
    createdSessions.push(brain.name, idleSub.name, otherSub.name);
    upsertSession(brain);
    upsertSession(idleSub);
    upsertSession(otherSub);

    let releaseStop!: () => void;
    const stopPromise = actualAutoProvision.discardCreatedSessionIfUnassigned(idleSub.name, {
      getSession: (name) => getSession(name),
      stopSubSession: () => new Promise<void>((resolve) => { releaseStop = resolve; }),
    });
    await vi.waitFor(() => expect(actualAutoProvision.isSessionBeingDiscarded(idleSub.name)).toBe(true));

    // 1) Real provisionSupervisionTarget (transport) MUST NOT reuse idleSub while teardown is active.
    const cfg = makePoolConfig({
      agentType: 'claude-code-sdk',
      providerFamily: 'anthropic',
      runtimeType: 'transport',
      model: 'claude-sonnet-4-6',
      role: 'both',
    });
    let launchedNew = false;
    const provResult = await actualAutoProvision.provisionSupervisionTarget({
      parentSessionName: brain.name,
      pool: 'primary',
      provenance: 'manual_explicit',
      requestedExecutionConfig: cfg,
      excludeSessionNames: [otherSub.name],
      idempotencyKey: 'backup-must-skip-discarding',
      taskPairOnDemand: true,
    }, {
      now: () => now,
      listSessions: () => [brain, getSession(idleSub.name)!, otherSub],
      getSession: (name) => (name === idleSub.name ? getSession(idleSub.name) : [brain, otherSub].find((s) => s.name === name)),
      startSubSession: async () => {
        launchedNew = true;
        throw new Error('stop_after_confirming_no_reuse');
      },
      stopSubSession: async () => true,
      hasActiveSupervisionLease: () => false,
      countActiveSupervisionAssignments: () => 0,
      readyTimeoutMs: 500,
      cooldownMs: 0,
      idleReapMs: 60_000,
    });
    expect(launchedNew).toBe(true);
    expect(provResult.ok).toBe(false);

    // 2) taskPairService.applyMarker refuses NEW DISPATCH and REASSIGN bindings to the discarding session.
    const rejectedDispatch = taskPairService.applyMarker({
      project: PROJECT,
      writer: brain.name,
      marker: { verb: 'DISPATCH', knownVerb: 'DISPATCH', taskId: 'tsk_reject_discard_d', attrs: { executor: idleSub.name, auditor: otherSub.name } },
      source: 'queue',
      now,
      eventId: 'evt-reject-discard-d',
    });
    expect(rejectedDispatch.unusual).toBe(true);
    expect(getTaskPairStore().getPair(PROJECT, 'tsk_reject_discard_d')).toBeUndefined();

    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_reject_discard_r',
      brain: brain.name,
      executor: otherSub.name,
      status: 'in_audit',
      flags: [],
      flagSides: {},
      round: 1,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 1,
      workspaceKind: 'none',
      createdAt: now,
      updatedAt: now,
    } satisfies TaskPairState);
    const rejectedReassign = taskPairService.applyMarker({
      project: PROJECT,
      writer: brain.name,
      marker: { verb: 'REASSIGN', knownVerb: 'REASSIGN', taskId: 'tsk_reject_discard_r', attrs: { auditor: idleSub.name } },
      source: 'heartbeat',
      now,
      eventId: 'evt-reject-discard-r',
    });
    expect(rejectedReassign.unusual).toBe(true);
    expect(getTaskPairStore().getPair(PROJECT, 'tsk_reject_discard_r')!.state.auditor).toBeUndefined();

    releaseStop();
    await stopPromise;
    expect(actualAutoProvision.isSessionBeingDiscarded(idleSub.name)).toBe(false);

    // 3) Queue admission aborts dispatch if the selected candidate enters discard DURING async prepareWorkspace.
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_queue_discard_mid_prep',
      brain: brain.name,
      status: 'queued',
      flags: [],
      flagSides: {},
      round: 0,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 0,
      brief: '- [ ][ ] 1. Test mid-prepare discard race',
      createdAt: now,
      updatedAt: now,
    } satisfies TaskPairState);
    let releaseMidStop!: () => void;
    let midStopPromise: Promise<boolean> | undefined;
    const prepSpy = vi.spyOn(taskPairService, 'prepareWorkspace').mockImplementationOnce(async () => {
      midStopPromise = actualAutoProvision.discardCreatedSessionIfUnassigned(idleSub.name, {
        getSession: (name) => getSession(name),
        stopSubSession: () => new Promise<void>((resolve) => { releaseMidStop = resolve; }),
      });
      await vi.waitFor(() => expect(actualAutoProvision.isSessionBeingDiscarded(idleSub.name)).toBe(true));
      return { ok: true, workspace: { status: 'active', kind: 'dir', path: `/tmp/${PROJECT}` } } as never;
    });
    const reconcileSpy = vi.spyOn(taskPairService, 'reconcileUncommittedWorkspace').mockImplementation(() => undefined);
    const pickOrder = [otherSub.name, idleSub.name];
    const automation = new TaskPairAutomation({
      now: () => now,
      isBusy: () => false,
      isRateLimited: () => false,
      isCapacityLimited: () => false,
      send: async () => undefined,
      pickCandidate: () => pickOrder.shift(),
    });
    await automation.runQueue(PROJECT, brain.name);
    expect(prepSpy).toHaveBeenCalledTimes(1);
    expect(reconcileSpy).toHaveBeenCalledTimes(1);
    const queuedAfter = getTaskPairStore().getPair(PROJECT, 'tsk_queue_discard_mid_prep')!.state;
    expect(queuedAfter.status).toBe('queued');
    expect(queuedAfter.executor).toBeUndefined();
    expect(queuedAfter.auditor).toBeUndefined();
    releaseMidStop!();
    await midStopPromise;

    // 4) Teardown COMPLETED (deleted, flag cleared) BEFORE prepareWorkspace returns -> MUST stay queued.
    const deletedSub = makeSession({
      name: `deck_sub_${PROJECT}_deleted_mid_prep`,
      role: 'worker',
      parentSession: brain.name,
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      runtimeType: 'transport',
      activeModel: 'claude-sonnet-4-6',
    });
    createdSessions.push(deletedSub.name);
    upsertSession(deletedSub);
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_queue_deleted_mid_prep',
      brain: brain.name,
      status: 'queued',
      flags: [],
      flagSides: {},
      round: 0,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 0,
      brief: '- [ ][ ] 1. Test deleted-before-return race',
      createdAt: now,
      updatedAt: now,
    } satisfies TaskPairState);
    const prepDeletedSpy = vi.spyOn(taskPairService, 'prepareWorkspace').mockImplementationOnce(async () => {
      await actualAutoProvision.discardCreatedSessionIfUnassigned(deletedSub.name, {
        getSession: (name) => getSession(name),
        stopSubSession: async (name) => { removeSession(name); return true; },
      });
      expect(getSession(deletedSub.name)).toBeUndefined();
      expect(actualAutoProvision.isSessionBeingDiscarded(deletedSub.name)).toBe(false);
      return { ok: true, workspace: { status: 'active', kind: 'dir', path: `/tmp/${PROJECT}` } } as never;
    });
    const reconcileDeletedSpy = vi.spyOn(taskPairService, 'reconcileUncommittedWorkspace').mockClear().mockImplementation(() => undefined);
    const deletedPickOrder = [otherSub.name, deletedSub.name];
    const automationDeleted = new TaskPairAutomation({
      now: () => now,
      isBusy: () => false,
      isRateLimited: () => false,
      isCapacityLimited: () => false,
      send: async () => undefined,
      pickCandidate: () => deletedPickOrder.shift(),
    });
    await automationDeleted.runQueue(PROJECT, brain.name);
    expect(prepDeletedSpy).toHaveBeenCalledTimes(1);
    expect(reconcileDeletedSpy).toHaveBeenCalledTimes(1);
    const deletedAfter = getTaskPairStore().getPair(PROJECT, 'tsk_queue_deleted_mid_prep')!.state;
    expect(deletedAfter.status).toBe('queued');
    expect(deletedAfter.executor).toBeUndefined();
    expect(deletedAfter.auditor).toBeUndefined();

    // 5) Same session name replaced by a DIFFERENT sessionInstanceId BEFORE prepareWorkspace returns -> MUST stay queued.
    const replacedSub = makeSession({
      name: `deck_sub_${PROJECT}_replaced_mid_prep`,
      role: 'worker',
      parentSession: brain.name,
      agentType: 'claude-code-sdk',
      providerId: 'anthropic',
      runtimeType: 'transport',
      activeModel: 'claude-sonnet-4-6',
    });
    createdSessions.push(replacedSub.name);
    upsertSession(replacedSub);
    const originalInstanceId = getSession(replacedSub.name)!.sessionInstanceId;
    putTaskPairFixture(getTaskPairStore(), PROJECT, {
      taskId: 'tsk_queue_replaced_mid_prep',
      brain: brain.name,
      status: 'queued',
      flags: [],
      flagSides: {},
      round: 0,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 0,
      brief: '- [ ][ ] 1. Test replaced-instance race',
      createdAt: now,
      updatedAt: now,
    } satisfies TaskPairState);
    const prepReplacedSpy = vi.spyOn(taskPairService, 'prepareWorkspace').mockImplementationOnce(async () => {
      removeSession(replacedSub.name);
      upsertSession(makeSession({
        name: replacedSub.name,
        role: 'worker',
        parentSession: brain.name,
        agentType: 'claude-code-sdk',
        providerId: 'anthropic',
        runtimeType: 'transport',
        activeModel: 'claude-sonnet-4-6',
      }));
      expect(getSession(replacedSub.name)!.sessionInstanceId).not.toBe(originalInstanceId);
      return { ok: true, workspace: { status: 'active', kind: 'dir', path: `/tmp/${PROJECT}` } } as never;
    });
    const reconcileReplacedSpy = vi.spyOn(taskPairService, 'reconcileUncommittedWorkspace').mockClear().mockImplementation(() => undefined);
    const replacedPickOrder = [otherSub.name, replacedSub.name];
    const automationReplaced = new TaskPairAutomation({
      now: () => now,
      isBusy: () => false,
      isRateLimited: () => false,
      isCapacityLimited: () => false,
      send: async () => undefined,
      pickCandidate: () => replacedPickOrder.shift(),
    });
    await automationReplaced.runQueue(PROJECT, brain.name);
    expect(prepReplacedSpy).toHaveBeenCalledTimes(1);
    expect(reconcileReplacedSpy).toHaveBeenCalledTimes(1);
    const replacedAfter = getTaskPairStore().getPair(PROJECT, 'tsk_queue_replaced_mid_prep')!.state;
    expect(replacedAfter.status).toBe('queued');
    expect(replacedAfter.executor).toBeUndefined();
    expect(replacedAfter.auditor).toBeUndefined();
  });
});
