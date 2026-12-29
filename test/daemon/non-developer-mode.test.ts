import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextNamespace } from '../../shared/context-types.js';
import {
  NON_DEVELOPER_MODE_PREF_KEY,
  NON_DEVELOPER_MODE_PREF_VALUES,
  USER_UI_MODES,
} from '../../shared/non-developer-mode.js';
import {
  EXECUTION_POOL_DAEMON_INTERNAL_TOOLS,
  validateExecutionPoolMcpPatch,
} from '../../shared/execution-pool-mcp.js';
import { TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT, TASK_PAIR_CREATED_SESSION_REASONS } from '../../shared/task-pair.js';
import { buildSupervisionExecutionCapabilityId } from '../../shared/supervision-execution-pool.js';
import { SUPERVISION_MODE } from '../../shared/supervision-config.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { createMemoryMcpToolHandlers } from '../../src/daemon/memory-mcp-tools.js';
import {
  createExecutionPoolMcpToolHandlers,
  createSupervisorDefaultsExecutionPoolDeps,
} from '../../src/daemon/execution-pool-mcp-tools.js';
import { listSendTargets } from '../../src/daemon/send-tool.js';
import {
  __reloadSupervisorDefaultsCacheFromDiskForTests,
  __resetSupervisorDefaultsCacheForTests,
  __setCachedNonDeveloperModeForTests,
  applyPushedSupervisorDefaults,
  getCachedNonDeveloperMode,
  refreshSupervisorDefaultsCache,
  updateSupervisorDefaultsCache,
} from '../../src/daemon/supervisor-defaults-cache.js';
import { compileAgentContextArtifact } from '../../src/agent/transport-runtime-assembly.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { isProviderLimitedError } from '../../src/agent/transport-provider.js';
import type {
  AgentMessage,
  MessageDelta,
} from '../../shared/agent-message.js';
import type {
  ProviderContextPayload,
  ProviderCapabilities,
  ProviderError,
  ProviderStatusUpdate,
  ProviderUsageUpdate,
  SessionConfig,
  ToolCallEvent,
  TransportProvider,
} from '../../src/agent/transport-provider.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import {
  isBrainIdenticalSession,
  listDefaultPoolSessions,
  listTaskPairCandidates,
  resolveBrainIdenticalProvisionConfig,
} from '../../src/daemon/task-pairs/pool.js';
import {
  ensurePairSessions,
  resolveCreationConfig,
  setPairSessionCreationDepsForTests,
} from '../../src/daemon/task-pairs/session-creation.js';
import { TaskPairStore, setTaskPairStoreForTests } from '../../src/daemon/task-pairs/store.js';
import { setTaskPairDeliveryDepsForTests } from '../../src/daemon/task-pairs/delivery.js';
import { getSession, listSessions, removeSession, upsertSession, type SessionRecord } from '../../src/store/session-store.js';
import { runExclusive } from '../../src/util/keyed-mutex.js';
import * as bindFlow from '../../src/bind/bind-flow.js';

const PROJECT = 'ndevproj';
const BRAIN = 'deck_ndevproj_brain';

function makeSession(name: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name,
    projectName: PROJECT,
    role: 'w1',
    agentType: 'deepseek-harness',
    projectDir: '/tmp/ndevproj',
    state: 'idle',
    sessionInstanceId: `inst_${name}`,
    runtimeEpoch: `epoch_${name}`,
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  } as SessionRecord;
}

const brainCaller: McpRuntimeCaller = {
  userId: 'u-nd',
  namespace: { scope: 'user_private', userId: 'u-nd', projectId: PROJECT } as ContextNamespace,
  sessionName: BRAIN,
  projectName: PROJECT,
  projectRoot: '/tmp/ndevproj',
  serverId: 'srv-nd',
  transport: 'in_process',
};

describe('Daemon Non-Developer Mode sync, Brain awareness & Brain-identical model fallback', () => {
  const registeredNames: string[] = [];

  beforeEach(() => {
    resetTransportQueueStoreForTests();
    __resetSupervisorDefaultsCacheForTests();
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setPairSessionCreationDepsForTests({});
    setTaskPairDeliveryDepsForTests({});
    registeredNames.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetTransportQueueStoreForTests();
    __resetSupervisorDefaultsCacheForTests();
    setPairSessionCreationDepsForTests({});
    setTaskPairDeliveryDepsForTests({});
    for (const name of registeredNames) {
      removeSession(name);
    }
    for (const s of listSessions()) {
      if (s.projectName === PROJECT) removeSession(s.name);
    }
  });

  it('caches nonDeveloperMode across WS push, SQLite reload, old-server WS omissions (direct & deferred), and HTTP poll', async () => {
    expect(getCachedNonDeveloperMode()).toBe(false);

    expect(applyPushedSupervisorDefaults({ backend: 'codex-sdk', model: 'gpt-6-luna' }, 10, true)).toBe(true);
    expect(getCachedNonDeveloperMode()).toBe(true);

    // Survives disk reload across daemon restart.
    __reloadSupervisorDefaultsCacheFromDiskForTests();
    expect(getCachedNonDeveloperMode()).toBe(true);

    // Stale lower-revision WS push must NOT roll back mode or defaults.
    expect(applyPushedSupervisorDefaults(null, 5)).toBe(true);
    expect(getCachedNonDeveloperMode()).toBe(true);

    // Accepted newer WS push from an older server omitting `nonDeveloperMode` MUST clear `true` -> `false` and persist it.
    expect(applyPushedSupervisorDefaults(null, 20)).toBe(true);
    expect(getCachedNonDeveloperMode()).toBe(false);
    __reloadSupervisorDefaultsCacheFromDiskForTests();
    expect(getCachedNonDeveloperMode()).toBe(false);

    // Concurrent updateSupervisorDefaultsCache + deferred WS push omitting `nonDeveloperMode` MUST also clear `true` -> `false`.
    expect(applyPushedSupervisorDefaults({ backend: 'codex-sdk', model: 'gpt-6-luna' }, 21, true)).toBe(true);
    expect(getCachedNonDeveloperMode()).toBe(true);

    vi.spyOn(bindFlow, 'loadCredentials').mockResolvedValue({
      serverId: 'srv-nd',
      token: 'tok',
      workerUrl: 'https://worker.example.test',
    });
    let resolvePutFetch!: (res: Response) => void;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return Promise.resolve(new Response(JSON.stringify({
          defaults: { backend: 'codex-sdk', model: 'gpt-6-luna' },
          nonDeveloperMode: true,
          revision: 21,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return new Promise<Response>((resolve) => {
        resolvePutFetch = resolve;
      });
    });

    const pendingUpdate = updateSupervisorDefaultsCache({ backend: 'codex-sdk', model: 'gpt-6-luna' });
    await vi.waitFor(() => expect(typeof resolvePutFetch).toBe('function'));
    // While PUT is in flight, an accepted newer WS push arrives from an older server omitting `nonDeveloperMode`.
    expect(applyPushedSupervisorDefaults(null, 30)).toBe(true);
    resolvePutFetch(new Response(JSON.stringify({
      defaults: { backend: 'codex-sdk', model: 'gpt-6-luna' },
      nonDeveloperMode: true,
      revision: 22,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await pendingUpdate;
    expect(getCachedNonDeveloperMode()).toBe(false);

    // Older server HTTP payload omitting `nonDeveloperMode` also fails closed to `false` (developer mode).
    expect(applyPushedSupervisorDefaults({ backend: 'codex-sdk', model: 'gpt-6-luna' }, 31, true)).toBe(true);
    expect(getCachedNonDeveloperMode()).toBe(true);
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ defaults: { backend: 'codex-sdk', model: 'gpt-6-luna' }, revision: 32 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await refreshSupervisorDefaultsCache();
    expect(getCachedNonDeveloperMode()).toBe(false);
  });

  it('injects Brain Developer vs Non-Developer guidance with lightweight audit preservation and mid-session toggle turn updates', async () => {
    const devArtifact = compileAgentContextArtifact({
      userMessage: 'hi',
      sessionIdentity: { sessionName: BRAIN, role: 'brain' },
      nonDeveloperMode: false,
    });
    expect(devArtifact.sessionSystemText).toContain('Current User UI Mode: developer');
    expect(devArtifact.sessionSystemText).toContain('never the flagship');
    expect(devArtifact.sessionSystemText).not.toContain('explicitly ask the user which executor');
    expect(devArtifact.sessionSystemText).toContain('do NOT block waiting for user confirmation');
    expect(devArtifact.turnSystemText).toBeUndefined();

    // First turn, registered follow-up turn, and post-toggle turn in Non-Developer Mode MUST NOT carry contradictory Developer clauses.
    for (const opts of [
      { brainContractRegistered: false, nonDeveloperModeTransition: false },
      { brainContractRegistered: true, nonDeveloperModeTransition: false },
      { brainContractRegistered: false, nonDeveloperModeTransition: true },
    ]) {
      const nonDevArtifact = compileAgentContextArtifact({
        userMessage: '整理报表',
        sessionIdentity: { sessionName: BRAIN, role: 'brain' },
        nonDeveloperMode: true,
        ...opts,
      });
      expect(nonDevArtifact.sessionSystemText).toContain('Current User UI Mode: non_developer');
      expect(nonDevArtifact.sessionSystemText).toContain('auditor="none"');
      expect(nonDevArtifact.sessionSystemText).toContain('applies when audit mode is on or explicitly requested; when audit mode is off, pair dispatch is unchanged and auditor defaults to "none" unless requested');
      expect(nonDevArtifact.sessionSystemText).toContain('Objective self-verifiable, bounded tasks');
      expect(nonDevArtifact.sessionSystemText).toContain('network reachability to target IP');
      expect(nonDevArtifact.sessionSystemText).toContain('NOT exempt regardless of task size even if one probe passes');
      expect(nonDevArtifact.sessionSystemText).toContain('MUST use one independent executor + auditor pair');
      expect(nonDevArtifact.sessionSystemText).toContain('PPT decks');
      expect(nonDevArtifact.sessionSystemText).toContain('critical financial/business/statistical data tables and reconciliations');
      expect(nonDevArtifact.sessionSystemText).toContain('Never split a single task requiring execution plus audit');
      expect(nonDevArtifact.sessionSystemText).toMatch(/compliance\/security/i);
      expect(nonDevArtifact.sessionSystemText).toContain('falling back to your own exact Brain model');
      expect(nonDevArtifact.sessionSystemText).not.toContain('never the flagship');
      expect(nonDevArtifact.sessionSystemText).not.toContain('explicitly ask the user which executor');
      expect(nonDevArtifact.sessionSystemText).not.toContain(
        'multi-step, cross-file, test/real-machine, integration, performance, security or substantial code/engineering tasks use an executor plus auditor',
      );
      if (opts.nonDeveloperModeTransition) {
        expect(nonDevArtifact.turnSystemText).toContain('non_developer');
      } else {
        expect(nonDevArtifact.turnSystemText).toBeUndefined();
      }
    }

    // Worker sessions do NOT receive Brain UI mode prompt sections.
    const workerArtifact = compileAgentContextArtifact({
      userMessage: 'work',
      sessionIdentity: { sessionName: 'deck_ndevproj_w1', role: 'w1' },
      nonDeveloperMode: true,
    });
    expect(workerArtifact.sessionSystemText ?? '').not.toContain('Current User UI Mode:');

    // Mid-session toggle updates a running TransportSessionRuntime Brain session immediately on next turn.
    const sentPayloads: ProviderContextPayload[] = [];
    const refreshCalls: string[] = [];
    let completeCb: ((sid: string, msg: AgentMessage) => void) | null = null;
    const capabilities: ProviderCapabilities = {
      streaming: true,
      toolCalling: false,
      approval: false,
      sessionRestore: false,
      multiTurn: true,
      attachments: false,
      contextSupport: 'full-normalized-context-injection',
    };
    const provider: TransportProvider = {
      id: 'codex-sdk',
      connectionMode: 'persistent',
      sessionOwnership: 'provider',
      capabilities,
      connect: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue('prov-1'),
      endSession: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockImplementation(async (_sid: string, payload: ProviderContextPayload) => {
        sentPayloads.push(payload);
      }),
      cancel: vi.fn().mockResolvedValue(undefined),
      refreshSessionSystemText: vi.fn().mockImplementation((sid: string) => {
        refreshCalls.push(sid);
      }),
      onDelta: (_cb: (sid: string, d: MessageDelta) => void) => () => undefined,
      onComplete: (cb: (sid: string, msg: AgentMessage) => void) => {
        completeCb = cb;
        return () => { completeCb = null; };
      },
      onError: (_cb: (sid: string, e: ProviderError) => void) => () => undefined,
      onApprovalRequest: () => () => undefined,
      onStatus: (_cb: (sid: string, s: ProviderStatusUpdate) => void) => () => undefined,
      onUsage: (_cb: (sid: string, u: ProviderUsageUpdate) => void) => () => undefined,
      onToolCall: (_cb: (sid: string, t: ToolCallEvent) => void) => () => undefined,
      respondApproval: vi.fn().mockResolvedValue(undefined),
      isProviderLimitedError,
    };

    const runtime = new TransportSessionRuntime(provider, BRAIN);
    runtime.setSessionIdentity(BRAIN, null, 'brain');
    await runtime.initialize({ sessionKey: BRAIN } as SessionConfig);

    __setCachedNonDeveloperModeForTests(false);
    await runtime.send('first turn in developer mode');
    await vi.waitFor(() => expect(sentPayloads.length).toBe(1));
    expect(sentPayloads[0]?.sessionSystemText).toContain('Current User UI Mode: developer');
    expect(sentPayloads[0]?.turnSystemText).toBeUndefined();
    completeCb?.('prov-1', {
      id: 'm1',
      sessionId: 'prov-1',
      kind: 'text',
      role: 'assistant',
      content: 'ok',
      timestamp: Date.now(),
      status: 'complete',
    } as AgentMessage);

    // User toggles Non-Developer Mode ON mid-session without restarting the session.
    __setCachedNonDeveloperModeForTests(true);
    await runtime.send('second turn after toggle');
    await vi.waitFor(() => expect(sentPayloads.length).toBe(2));
    expect(refreshCalls).toEqual(['prov-1']);
    expect(sentPayloads[1]?.sessionSystemText).toContain('Current User UI Mode: non_developer');
    expect(sentPayloads[1]?.turnSystemText).toContain('non_developer');
    expect(sentPayloads[1]?.turnSystemText).toContain('when audit mode is on or explicitly requested');
    expect(sentPayloads[1]?.turnSystemText).toContain('bounded objective self-verifiable tasks');
    expect(sentPayloads[1]?.turnSystemText).toContain('irreversible/security/wide-regression NOT exempt regardless of size');
    expect(sentPayloads[1]?.turnSystemText).toContain('auditor="none"');
    expect(sentPayloads[1]?.turnSystemText).toContain('MUST use one independent executor+auditor pair');
    expect(sentPayloads[1]?.turnSystemText).toContain('never split into two auditor="none" tasks');
    expect(sentPayloads[1]?.turnSystemText).toContain('when off, pair dispatch is unchanged and auditor defaults to "none" unless requested');
    await runtime.kill();
  });

  it('surfaces live nonDeveloperMode and userUiMode on send_list_targets and execution_pool_get', async () => {
    const brain = makeSession(BRAIN, { role: 'brain', agentType: 'claude-code-sdk', activeModel: 'claude-opus-4-6' });
    const worker = makeSession('deck_ndevproj_w1', { parentSession: BRAIN, agentType: 'claude-code-sdk', activeModel: 'claude-sonnet-4-6' });

    __setCachedNonDeveloperModeForTests(true);
    const listed = listSendTargets(
      { userId: 'u', sessionName: BRAIN, projectName: PROJECT, projectRoot: '/tmp/ndevproj' },
      {},
      { listSessions: () => [brain, worker] },
    );
    expect(listed.status).toBe('ok');
    if (listed.status === 'ok') {
      expect(listed.nonDeveloperMode).toBe(true);
      expect(listed.userUiMode).toBe(USER_UI_MODES.NON_DEVELOPER);
    }

    const poolTools = createExecutionPoolMcpToolHandlers(brainCaller, {
      getDefaults: () => null,
      isProjectBrain: () => true,
      probeSdks: () => null,
      loadKnowledge: () => [],
    });
    const nonDevPool = await poolTools.execution_pool_get() as Record<string, unknown>;
    expect(nonDevPool.nonDeveloperMode).toBe(true);
    expect(nonDevPool.userUiMode).toBe(USER_UI_MODES.NON_DEVELOPER);
    expect(String(nonDevPool.autoExecutionGuidance ?? '')).toContain('when audit mode is on (or explicitly requested)');
    expect(String(nonDevPool.autoExecutionGuidance ?? '')).toContain('bounded objective self-verifiable tasks');
    expect(String(nonDevPool.autoExecutionGuidance ?? '')).toContain('irreversible/security/wide-regression NOT exempt regardless of size');
    expect(String(nonDevPool.autoExecutionGuidance ?? '')).toContain('MUST use one executor+auditor pair');
    expect(String(nonDevPool.autoExecutionGuidance ?? '')).toContain('never split into two auditor="none" tasks');
    expect(String(nonDevPool.autoExecutionGuidance ?? '')).toContain('when audit mode is off, pair dispatch is unchanged and auditor defaults to "none" unless requested.');
    expect(nonDevPool.askUser).toBeUndefined();
    expect(typeof nonDevPool.autoExecutionGuidance).toBe('string');

    __setCachedNonDeveloperModeForTests(false);
    const devPool = await poolTools.execution_pool_get() as Record<string, unknown>;
    expect(devPool.nonDeveloperMode).toBe(false);
    expect(devPool.userUiMode).toBe(USER_UI_MODES.DEVELOPER);
    expect(typeof devPool.askUser).toBe('string');
  });

  it('falls back to the Brain exact model when secondary tier is missing or unavailable in Non-Developer Mode without regressing Developer Mode', async () => {
    const deepseekBrain = makeSession(BRAIN, {
      role: 'brain',
      agentType: 'deepseek-harness',
      activeModel: 'deepseek-reasoner',
    });

    const identicalConfig = resolveBrainIdenticalProvisionConfig(deepseekBrain);
    expect(identicalConfig).toMatchObject({
      agentType: 'deepseek-harness',
      providerFamily: 'deepseek',
      model: 'deepseek-reasoner',
    });

    // Developer Mode (`false`) now also falls back to Brain's exact own agentType + model
    // when no pool entry or secondary launch model exists.
    __setCachedNonDeveloperModeForTests(false);
    expect(resolveCreationConfig(deepseekBrain, undefined)).toMatchObject({
      ok: true,
      config: { agentType: 'deepseek-harness', model: 'deepseek-reasoner' },
    });

    // Non-Developer Mode (`true`) resolves directly to Brain's exact own agentType + model.
    __setCachedNonDeveloperModeForTests(true);
    expect(resolveCreationConfig(deepseekBrain, undefined)).toMatchObject({
      ok: true,
      config: { agentType: 'deepseek-harness', model: 'deepseek-reasoner' },
    });

    // Respects explicit same-model session matching and secondary preference when secondary exists.
    const sameModelSub = makeSession('deck_sub_ds1', {
      parentSession: BRAIN,
      agentType: 'deepseek-harness',
      activeModel: 'deepseek-reasoner',
    });
    expect(isBrainIdenticalSession(deepseekBrain, sameModelSub)).toBe(true);
    expect(listDefaultPoolSessions(BRAIN, new Set([BRAIN]), {
      listSessions: () => [deepseekBrain, sameModelSub],
      getSession: (n) => (n === BRAIN ? deepseekBrain : n === 'deck_sub_ds1' ? sameModelSub : undefined),
    }).map((s) => s.name)).toEqual(['deck_sub_ds1']);

    const anthropicBrain = makeSession(BRAIN, {
      role: 'brain',
      agentType: 'claude-code-sdk',
      activeModel: 'claude-opus-4-6',
    });
    const secondarySub = makeSession('deck_sub_sonnet', {
      parentSession: BRAIN,
      agentType: 'claude-code-sdk',
      activeModel: 'claude-sonnet-4-6',
      updatedAt: 20,
    });
    const opusSub = makeSession('deck_sub_opus', {
      parentSession: BRAIN,
      agentType: 'claude-code-sdk',
      activeModel: 'claude-opus-4-6',
      updatedAt: 1,
    });
    const candidateNames = listTaskPairCandidates(
      { brain: BRAIN, role: 'executor', pool: 'primary', exclude: new Set() },
      {
        listSessions: () => [anthropicBrain, opusSub, secondarySub],
        getSession: (n) => [anthropicBrain, opusSub, secondarySub].find((s) => s.name === n),
        hasPendingMessages: () => false,
      },
    ).map((s) => s.name);
    // Secondary tier comes BEFORE Brain-identical fallback when both exist.
    expect(candidateNames).toEqual(['deck_sub_sonnet', 'deck_sub_opus']);
  });

  it('retries runtime creation failure on secondary tier using Brain exact model in Non-Developer Mode and respects project cap', async () => {
    __setCachedNonDeveloperModeForTests(true);
    const anthropicBrain = makeSession(BRAIN, {
      role: 'brain',
      agentType: 'claude-code-sdk',
      activeModel: 'claude-opus-4-6',
    });
    const worldSessions: SessionRecord[] = [anthropicBrain];
    const attemptedModels: string[] = [];
    let counter = 0;

    const ensured = await ensurePairSessions(
      { brain: BRAIN, project: PROJECT, taskId: 'tsk_fallback', auditor: 'none' },
      {
        listSessions: () => worldSessions,
        getSession: (name) => worldSessions.find((s) => s.name === name),
        hasPendingMessages: () => false,
        createSession: async (req) => {
          attemptedModels.push(req.config.model);
          if (req.config.model.includes('sonnet')) {
            return { ok: false, reason: 'launch_failed', detail: 'sonnet unavailable' };
          }
          const createdName = `deck_sub_fb_${++counter}`;
          const rec = makeSession(createdName, {
            parentSession: BRAIN,
            agentType: req.config.agentType,
            activeModel: req.config.model,
            autoCreatedMetadata: {
              autoCreated: true,
              source: 'task_pair',
              createdBy: BRAIN,
              pairTaskId: 'tsk_fallback',
              role: 'executor',
              reason: TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT,
              createdAt: 1,
            },
          });
          worldSessions.push(rec);
          return { ok: true, target: rec, created: true, announced: true };
        },
      },
    );

    expect(ensured.ok).toBe(true);
    expect(attemptedModels).toEqual(['sonnet', 'claude-opus-4-6']);
    if (ensured.ok) {
      expect(ensured.executor).toBe('deck_sub_fb_1');
    }

    // Configured pool failure in Non-Developer Mode tries same-family secondary BEFORE Brain-identical fallback,
    // and falls back to Brain-identical only when both pool and secondary fail.
    const poolConfig = {
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      runtimeType: 'transport' as const,
      model: 'gpt-6-luna',
      role: 'both' as const,
      capabilityId: buildSupervisionExecutionCapabilityId({
        agentType: 'codex-sdk',
        providerFamily: 'openai',
        runtimeType: 'transport',
        model: 'gpt-6-luna',
      }),
    };
    const pooledBrain = makeSession(BRAIN, {
      role: 'brain',
      agentType: 'claude-code-sdk',
      activeModel: 'claude-opus-4-6',
      transportConfig: {
        supervision: {
          mode: SUPERVISION_MODE.SUPERVISED,
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: {
              configs: [poolConfig],
              controls: { maxConcurrency: 5 },
            },
            economyTaskPool: { configs: [], controls: { maxConcurrency: 2 } },
          },
        },
      },
    });

    const poolThenSecondaryAttempts: string[] = [];
    const poolThenSecondaryWorld: SessionRecord[] = [pooledBrain];
    const poolThenSecondary = await ensurePairSessions(
      { brain: BRAIN, project: PROJECT, taskId: 'tsk_pool_to_sec', auditor: 'none' },
      {
        listSessions: () => poolThenSecondaryWorld,
        getSession: (name) => poolThenSecondaryWorld.find((s) => s.name === name),
        hasPendingMessages: () => false,
        createSession: async (req) => {
          poolThenSecondaryAttempts.push(req.config.model);
          if (req.config.model === 'gpt-6-luna') {
            return { ok: false, reason: 'launch_failed', detail: 'pool model failed' };
          }
          const rec = makeSession('deck_sub_sec_win', {
            parentSession: BRAIN,
            agentType: req.config.agentType,
            activeModel: req.config.model,
            autoCreatedMetadata: {
              autoCreated: true,
              source: 'task_pair',
              createdBy: BRAIN,
              pairTaskId: 'tsk_pool_to_sec',
              role: 'executor',
              reason: TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT,
              createdAt: 1,
            },
          });
          poolThenSecondaryWorld.push(rec);
          return { ok: true, target: rec, created: true, announced: true };
        },
      },
    );
    expect(poolThenSecondary.ok).toBe(true);
    expect(poolThenSecondaryAttempts).toEqual(['gpt-6-luna', 'sonnet']);

    const poolAndSecFailAttempts: string[] = [];
    const poolAndSecFailWorld: SessionRecord[] = [pooledBrain];
    const poolAndSecFail = await ensurePairSessions(
      { brain: BRAIN, project: PROJECT, taskId: 'tsk_pool_sec_to_brain', auditor: 'none' },
      {
        listSessions: () => poolAndSecFailWorld,
        getSession: (name) => poolAndSecFailWorld.find((s) => s.name === name),
        hasPendingMessages: () => false,
        createSession: async (req) => {
          poolAndSecFailAttempts.push(req.config.model);
          if (req.config.model === 'gpt-6-luna' || req.config.model === 'sonnet') {
            return { ok: false, reason: 'launch_failed', detail: `${req.config.model} unavailable` };
          }
          const rec = makeSession('deck_sub_brain_win', {
            parentSession: BRAIN,
            agentType: req.config.agentType,
            activeModel: req.config.model,
            autoCreatedMetadata: {
              autoCreated: true,
              source: 'task_pair',
              createdBy: BRAIN,
              pairTaskId: 'tsk_pool_sec_to_brain',
              role: 'executor',
              reason: TASK_PAIR_CREATED_SESSION_REASONS.DEFAULT,
              createdAt: 1,
            },
          });
          poolAndSecFailWorld.push(rec);
          return { ok: true, target: rec, created: true, announced: true };
        },
      },
    );
    expect(poolAndSecFail.ok).toBe(true);
    expect(poolAndSecFailAttempts).toEqual(['gpt-6-luna', 'sonnet', 'claude-opus-4-6']);

    // In Developer Mode, configured pool failure still stops cleanly without fallback.
    __setCachedNonDeveloperModeForTests(false);
    const devAttempts: string[] = [];
    const devPoolFail = await ensurePairSessions(
      { brain: BRAIN, project: PROJECT, taskId: 'tsk_dev_pool_fail', auditor: 'none' },
      {
        listSessions: () => [pooledBrain],
        getSession: (name) => (name === BRAIN ? pooledBrain : undefined),
        hasPendingMessages: () => false,
        createSession: async (req) => {
          devAttempts.push(req.config.model);
          return { ok: false, reason: 'launch_failed', detail: 'pool failed in dev mode' };
        },
      },
    );
    expect(devPoolFail.ok).toBe(false);
    expect(devAttempts).toEqual(['gpt-6-luna', 'sonnet', 'claude-opus-4-6']);
    __setCachedNonDeveloperModeForTests(true);

    // Per-project auto-creation cap must still be honored in Non-Developer Mode.
    const cappedWorld: SessionRecord[] = [anthropicBrain];
    for (let i = 0; i < TASK_PAIR_AUTO_CREATED_SESSION_MAX_PER_PROJECT; i++) {
      cappedWorld.push(makeSession(`deck_sub_cap_${i}`, {
        parentSession: BRAIN,
        agentType: 'codex-sdk',
        activeModel: 'gpt-6-luna',
        autoCreatedMetadata: {
          autoCreated: true,
          source: 'task_pair',
          createdBy: BRAIN,
          pairTaskId: 'tsk_old',
          role: 'executor',
          reason: TASK_PAIR_CREATED_SESSION_REASONS.CONFIGURED_POOL,
          createdAt: 1,
        },
      }));
    }
    const cappedResult = await ensurePairSessions(
      { brain: BRAIN, project: PROJECT, taskId: 'tsk_over_cap' },
      {
        listSessions: () => cappedWorld,
        getSession: (name) => cappedWorld.find((s) => s.name === name),
        hasPendingMessages: () => false,
        createSession: async () => {
          throw new Error('must not create beyond per-project cap');
        },
      },
    );
    expect(cappedResult.ok).toBe(false);
  });

  it('suppresses pair_create executionPoolRecommendation in Non-Developer Mode while keeping it in Developer Mode', async () => {
    const brain = makeSession(BRAIN, {
      role: 'brain',
      agentType: 'claude-code-sdk',
      activeModel: 'claude-opus-4-6',
    });
    const sub1 = makeSession('deck_sub_e1', {
      parentSession: BRAIN,
      agentType: 'claude-code-sdk',
      activeModel: 'claude-sonnet-4-6',
    });
    const sub2 = makeSession('deck_sub_a1', {
      parentSession: BRAIN,
      agentType: 'claude-code-sdk',
      activeModel: 'claude-sonnet-4-6',
    });
    upsertSession(brain);
    upsertSession(sub1);
    upsertSession(sub2);
    registeredNames.push(brain.name, sub1.name, sub2.name);

    setPairSessionCreationDepsForTests({
      listSessions: () => [getSession(brain.name)!, getSession(sub1.name)!, getSession(sub2.name)!],
      getSession: (name) => getSession(name),
      hasPendingMessages: () => false,
    });
    setTaskPairDeliveryDepsForTests({
      send: async () => ({ status: 'delivered' as const }),
    });

    const recommendExecutionPool = vi.fn().mockResolvedValue({
      currentBrain: { sessionName: BRAIN, agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: 'claude-opus-4-6' },
      availableSdks: [],
      unknownModels: [],
      needsModelResearch: false,
      recommendedPresets: [{
        id: 'preset-1',
        label: 'Anthropic Secondary',
        recommended: true,
        primaryEntries: [{ provider: 'claude-code-sdk', model: 'claude-sonnet-4-6', role: 'both', enabled: true }],
        economyEntries: [],
        concurrencyCap: 4,
      }],
      customAllowed: true,
    });

    const handlers = createMemoryMcpToolHandlers(brainCaller, {
      sendDeps: { listSessions: () => [getSession(brain.name)!, getSession(sub1.name)!, getSession(sub2.name)!] },
      recommendExecutionPool,
    });

    __setCachedNonDeveloperModeForTests(true);
    const nonDevCreate = await runExclusive(`test:${PROJECT}`, () => handlers.pair_create({
      taskId: 'tsk_nd_rec',
      title: 'Non-dev pair',
      brief: '- [ ][ ] verify automatic creation without pool prompt',
    })) as Record<string, unknown>;
    expect(nonDevCreate.status).toBe('ok');
    expect(nonDevCreate.executionPoolRecommendation).toBeUndefined();
    expect(recommendExecutionPool).not.toHaveBeenCalled();

    __setCachedNonDeveloperModeForTests(false);
    const devCreate = await runExclusive(`test:${PROJECT}`, () => handlers.pair_create({
      taskId: 'tsk_dev_rec',
      title: 'Dev pair',
      brief: '- [ ][ ] verify recommendation in developer mode',
    })) as Record<string, unknown>;
    expect(devCreate.status).toBe('ok');
    expect(devCreate.executionPoolRecommendation).toBeDefined();
    expect(recommendExecutionPool).toHaveBeenCalledTimes(1);
  });

  it('supports standalone and combined nonDeveloperMode writes via execution_pool_set with strict validation, owner gating, retry, and old-server safety', async () => {
    // Shared contract strict boolean validation
    expect(validateExecutionPoolMcpPatch({ nonDeveloperMode: true })).toEqual({ nonDeveloperMode: true });
    expect(validateExecutionPoolMcpPatch({ nonDeveloperMode: false })).toEqual({ nonDeveloperMode: false });
    for (const bad of ['true', 1, null, {}]) {
      expect(validateExecutionPoolMcpPatch({ nonDeveloperMode: bad })).toEqual({
        error: 'nonDeveloperMode must be boolean',
      });
    }
    expect(NON_DEVELOPER_MODE_PREF_KEY).toBe('non_developer_mode');
    expect(NON_DEVELOPER_MODE_PREF_VALUES.NON_DEVELOPER).toBe('non_developer');

    vi.spyOn(bindFlow, 'loadCredentials').mockResolvedValue({
      serverId: 'srv-owner',
      token: 'tok',
      workerUrl: 'https://worker.example.test',
    });

    const baseDefaults = {
      backend: 'codex-sdk',
      model: 'gpt-6-luna',
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
    };
    const putBodies: Array<Record<string, unknown>> = [];
    let currentServerNonDev = false;
    let currentRevision = 10;
    let supportedScopes: string[] = ['account', 'device'];
    let writableScope: 'account' | 'device' = 'account';
    let writeSupported = true;
    let conflictOnce = false;
    let oldServerOmitInPut = false;
    let oldServer400Standalone = false;
    let oldServerIgnoreToggle = false;
    let deferredPushDuringPut: { revision: number; nonDeveloperMode: boolean } | null = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return new Response(JSON.stringify({
          defaults: baseDefaults,
          accountDefaults: baseDefaults,
          nonDeveloperMode: currentServerNonDev,
          ...(writeSupported ? { nonDeveloperModeWriteSupported: true } : {}),
          scope: 'account',
          writableScope,
          supportedScopes,
          deviceOverrideEnabled: false,
          revision: currentRevision,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      putBodies.push(body);
      if (deferredPushDuringPut) {
        const push = deferredPushDuringPut;
        deferredPushDuringPut = null;
        expect(applyPushedSupervisorDefaults(baseDefaults, push.revision, push.nonDeveloperMode)).toBe(true);
      }
      if (conflictOnce) {
        conflictOnce = false;
        currentRevision += 1;
        return new Response(JSON.stringify({
          error: 'supervision_conflict',
          defaults: baseDefaults,
          nonDeveloperMode: currentServerNonDev,
          revision: currentRevision,
        }), { status: 409, headers: { 'Content-Type': 'application/json' } });
      }
      if (oldServer400Standalone && !('defaults' in body)) {
        return new Response(JSON.stringify({ error: 'invalid_supervision_defaults' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (!oldServerOmitInPut && !oldServerIgnoreToggle && typeof body.nonDeveloperMode === 'boolean') {
        currentServerNonDev = body.nonDeveloperMode;
      }
      currentRevision += 1;
      const resp: Record<string, unknown> = {
        ok: true,
        defaults: body.defaults ?? baseDefaults,
        accountDefaults: body.defaults ?? baseDefaults,
        scope: body.scope ?? 'account',
        savedScope: body.defaults ? (body.scope ?? 'account') : 'account',
        writableScope,
        supportedScopes,
        deviceOverrideEnabled: false,
        revision: currentRevision,
      };
      if (!oldServerOmitInPut) resp.nonDeveloperMode = currentServerNonDev;
      return new Response(JSON.stringify(resp), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });

    const ownerHandlers = createExecutionPoolMcpToolHandlers(brainCaller, {
      ...createSupervisorDefaultsExecutionPoolDeps(),
      isProjectBrain: () => true,
      probeSdks: async () => null,
      loadKnowledge: async () => [],
      resolveTurnAccess: async () => ({ kind: 'owner' }),
    });

    // 1. Standalone toggle ON omits defaults and scope, returns confirmed mode, updates cache
    const onRes = await ownerHandlers.execution_pool_set({ nonDeveloperMode: true });
    expect(onRes).toMatchObject({
      status: 'ok',
      nonDeveloperMode: true,
      userUiMode: 'non_developer',
      savedScope: 'account',
    });
    expect(putBodies[0]).toMatchObject({ nonDeveloperMode: true });
    expect(putBodies[0]).not.toHaveProperty('defaults');
    expect(putBodies[0]).not.toHaveProperty('scope');
    expect(getCachedNonDeveloperMode()).toBe(true);

    // 2. Standalone toggle OFF
    const offRes = await ownerHandlers.execution_pool_set({ nonDeveloperMode: false });
    expect(offRes).toMatchObject({
      status: 'ok',
      nonDeveloperMode: false,
      userUiMode: 'developer',
      savedScope: 'account',
    });
    expect(getCachedNonDeveloperMode()).toBe(false);

    // 3. Combined toggle + policy change sends both defaults and nonDeveloperMode
    putBodies.length = 0;
    const combinedRes = await ownerHandlers.execution_pool_set({
      nonDeveloperMode: true,
      auditByDefault: false,
    });
    expect(combinedRes).toMatchObject({
      status: 'ok',
      nonDeveloperMode: true,
      userUiMode: 'non_developer',
      auditByDefault: false,
    });
    expect(putBodies[0]).toMatchObject({ nonDeveloperMode: true });
    expect(putBodies[0]).toHaveProperty('defaults');

    // 4. 409 conflict retry preserves nonDeveloperMode
    putBodies.length = 0;
    conflictOnce = true;
    const retryRes = await ownerHandlers.execution_pool_set({ nonDeveloperMode: false });
    expect(retryRes).toMatchObject({ status: 'ok', nonDeveloperMode: false, userUiMode: 'developer' });
    expect(putBodies).toHaveLength(2);
    expect(putBodies[0]!.nonDeveloperMode).toBe(false);
    expect(putBodies[1]!.nonDeveloperMode).toBe(false);

    // 5. Deferred WS push with newer revision wins over PUT and is returned as authoritative mode
    deferredPushDuringPut = { revision: currentRevision + 10, nonDeveloperMode: false };
    const deferredRes = await ownerHandlers.execution_pool_set({ nonDeveloperMode: true });
    expect(deferredRes).toMatchObject({
      status: 'ok',
      nonDeveloperMode: false,
      userUiMode: 'developer',
    });
    expect(getCachedNonDeveloperMode()).toBe(false);

    // 6. Shared participant turn is rejected fail-closed with zero PUTs
    putBodies.length = 0;
    const participantHandlers = createExecutionPoolMcpToolHandlers(brainCaller, {
      ...createSupervisorDefaultsExecutionPoolDeps(),
      isProjectBrain: () => true,
      probeSdks: async () => null,
      loadKnowledge: async () => [],
      resolveTurnAccess: async () => ({ kind: 'participant' }),
    });
    const partRes = await participantHandlers.execution_pool_set({ nonDeveloperMode: true });
    expect(partRes).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(putBodies).toHaveLength(0);

    // 7. Device-only shared host fails closed before PUT
    supportedScopes = ['device'];
    writableScope = 'device';
    const sharedHostRes = await ownerHandlers.execution_pool_set({ nonDeveloperMode: true });
    expect(sharedHostRes).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(putBodies).toHaveLength(0);
    supportedScopes = ['account', 'device'];
    writableScope = 'account';

    // 8. Older server omitting nonDeveloperMode in PUT response fails closed (never falsely reports changed mode)
    oldServerOmitInPut = true;
    const omitRes = await ownerHandlers.execution_pool_set({ nonDeveloperMode: true });
    expect(omitRes).toMatchObject({ status: 'error', reason: 'feature_disabled' });
    expect(getCachedNonDeveloperMode()).toBe(false);
    oldServerOmitInPut = false;

    // 9. Older server returning 400 on standalone PUT without defaults fails closed
    oldServer400Standalone = true;
    const old400Res = await ownerHandlers.execution_pool_set({ nonDeveloperMode: true });
    expect(old400Res).toMatchObject({ status: 'error', reason: 'feature_disabled' });
    oldServer400Standalone = false;

    // 10. Older server ignoring nonDeveloperMode in combined PUT (echoing old false) fails closed
    currentServerNonDev = false;
    oldServerIgnoreToggle = true;
    const ignoreRes = await ownerHandlers.execution_pool_set({ nonDeveloperMode: true, auditByDefault: false });
    expect(ignoreRes).toMatchObject({ status: 'error', reason: 'feature_disabled' });
    expect(getCachedNonDeveloperMode()).toBe(false);
    oldServerIgnoreToggle = false;

    // 11. Round 2 P0 #3: GET missing nonDeveloperModeWriteSupported aborts combined write BEFORE PUT (zero partial commit!)
    putBodies.length = 0;
    writeSupported = false;
    const unsupportedCombinedRes = await ownerHandlers.execution_pool_set({
      nonDeveloperMode: true,
      auditByDefault: false,
    });
    expect(unsupportedCombinedRes).toMatchObject({ status: 'error', reason: 'feature_disabled' });
    expect(putBodies).toHaveLength(0);
    writeSupported = true;

    // 12. Round 2 P0 #3: deferred newer WS push MUST NOT mask an unapplied/ignored PUT response,
    // while still updating the cache with the newer pushed mode!
    currentServerNonDev = false;
    oldServerIgnoreToggle = true;
    deferredPushDuringPut = { revision: currentRevision + 20, nonDeveloperMode: true };
    const maskedRes = await ownerHandlers.execution_pool_set({ nonDeveloperMode: true });
    expect(maskedRes).toMatchObject({ status: 'error', reason: 'feature_disabled' });
    expect(getCachedNonDeveloperMode()).toBe(true);
    oldServerIgnoreToggle = false;

    // 13. Round 2 & 3 P0 #2: delegated mode writes MUST route through SET_SCOPED_WITH_MODE so an old
    // main daemon rejects combined { nonDeveloperMode, auditByDefault } BEFORE any policy write runs!
    const rpcCalls: Array<{ tool: string; input: unknown }> = [];
    let oldDaemonPolicyWrites = 0;
    const oldDaemonRejectsUnknown = createExecutionPoolMcpToolHandlers(brainCaller, {
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async (tool, input) => {
        rpcCalls.push({ tool, input });
        if (tool === EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE) {
          // Simulates old hook-server checking isExecutionPoolDaemonRpcToolName before touching defaults.
          throw Object.assign(new Error('daemon_execution_pool_tool_forbidden'), { statusCode: 400 });
        }
        oldDaemonPolicyWrites += 1;
        return { status: 'ok', configured: false, entries: [] };
      },
    });
    expect(await oldDaemonRejectsUnknown.execution_pool_set({
      nonDeveloperMode: true,
      auditByDefault: false,
    })).toMatchObject({ status: 'error', reason: 'feature_disabled' });
    expect(rpcCalls[0]?.tool).toBe(EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE);
    expect(oldDaemonPolicyWrites).toBe(0);

    // Same-version main daemon accepts SET_SCOPED_WITH_MODE and commits both updates cleanly
    const sameVersionCalls: Array<{ tool: string; input: unknown }> = [];
    const newDaemonCombined = createExecutionPoolMcpToolHandlers(brainCaller, {
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async (tool, input) => {
        sameVersionCalls.push({ tool, input });
        return {
          status: 'ok',
          configured: false,
          entries: [],
          auditByDefault: false,
          nonDeveloperMode: true,
          userUiMode: 'non_developer',
          nonDeveloperModeConfirmed: true,
        };
      },
    });
    expect(await newDaemonCombined.execution_pool_set({
      nonDeveloperMode: true,
      auditByDefault: false,
    })).toMatchObject({
      status: 'ok',
      auditByDefault: false,
      nonDeveloperMode: true,
      userUiMode: 'non_developer',
      nonDeveloperModeConfirmed: true,
    });
    expect(sameVersionCalls[0]?.tool).toBe(EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED_WITH_MODE);

    // Non-mode write keeps using SET_SCOPED for backwards compatibility with older main daemons
    const poolOnlyCalls: string[] = [];
    const poolOnlyHandler = createExecutionPoolMcpToolHandlers(brainCaller, {
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async (tool) => {
        poolOnlyCalls.push(tool);
        return { status: 'ok', configured: false, entries: [], auditByDefault: false };
      },
    });
    expect(await poolOnlyHandler.execution_pool_set({ auditByDefault: false })).toMatchObject({ status: 'ok' });
    expect(poolOnlyCalls).toEqual([EXECUTION_POOL_DAEMON_INTERNAL_TOOLS.SET_SCOPED]);

    // Defense-in-depth: even if an RPC returns status=ok without nonDeveloperModeConfirmed: true, reject!
    const oldDaemonDifferent = createExecutionPoolMcpToolHandlers(brainCaller, {
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async () => ({
        status: 'ok',
        configured: false,
        entries: [],
        nonDeveloperMode: false,
        userUiMode: 'developer',
      }),
    });
    expect(await oldDaemonDifferent.execution_pool_set({ nonDeveloperMode: true })).toMatchObject({
      status: 'error',
      reason: 'feature_disabled',
    });
    const oldDaemonSame = createExecutionPoolMcpToolHandlers(brainCaller, {
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async () => ({
        status: 'ok',
        configured: false,
        entries: [],
        nonDeveloperMode: true,
        userUiMode: 'non_developer',
      }),
    });
    expect(await oldDaemonSame.execution_pool_set({ nonDeveloperMode: true })).toMatchObject({
      status: 'error',
      reason: 'feature_disabled',
    });
    const newDaemonConfirmed = createExecutionPoolMcpToolHandlers(brainCaller, {
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async () => ({
        status: 'ok',
        configured: false,
        entries: [],
        nonDeveloperMode: true,
        userUiMode: 'non_developer',
        nonDeveloperModeConfirmed: true,
      }),
    });
    expect(await newDaemonConfirmed.execution_pool_set({ nonDeveloperMode: true })).toMatchObject({
      status: 'ok',
      nonDeveloperMode: true,
      userUiMode: 'non_developer',
      nonDeveloperModeConfirmed: true,
    });
    // Delegated call where concurrent deferred push won returns the authoritative confirmed result
    const newDaemonDeferredWin = createExecutionPoolMcpToolHandlers(brainCaller, {
      isProjectBrain: () => true,
      resolveTurnAccess: async () => ({ kind: 'owner' }),
      invokeDaemonTool: async () => ({
        status: 'ok',
        configured: false,
        entries: [],
        nonDeveloperMode: false,
        userUiMode: 'developer',
        nonDeveloperModeConfirmed: true,
      }),
    });
    expect(await newDaemonDeferredWin.execution_pool_set({ nonDeveloperMode: true })).toMatchObject({
      status: 'ok',
      nonDeveloperMode: false,
      userUiMode: 'developer',
      nonDeveloperModeConfirmed: true,
    });
  });
});
