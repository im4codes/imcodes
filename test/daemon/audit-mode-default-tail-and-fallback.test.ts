import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildTransportConfigWithSupervision,
  evaluateAutomaticSupervisionEnablement,
  extractSessionSupervisionSnapshot,
  isAuditModeEnabled,
  isAutomaticSupervisionEnabled,
  normalizeSessionSupervisionSnapshot,
  SUPERVISION_MODE,
} from '../../shared/supervision-config.js';
import {
  buildTaskPairMarkerContract,
  TASK_PAIR_ENGINE_ENV,
} from '../../shared/task-pair.js';
import {
  buildBrainManualOnlyDelegationContract,
  buildBrainSupervisedWorkDelegationContract,
  buildBrainWorkDelegationContractRef,
} from '../../src/daemon/supervision-prompts.js';
import { compileAgentContextArtifact } from '../../src/agent/transport-runtime-assembly.js';
import { resolveTaskPairEngineState } from '../../src/daemon/task-pairs/engine.js';
import {
  listTaskPairCandidates,
  resolveBrainIdenticalProvisionConfig,
} from '../../src/daemon/task-pairs/pool.js';
import {
  ensurePairSessions,
  setPairSessionCreationDepsForTests,
} from '../../src/daemon/task-pairs/session-creation.js';
import {
  listSessions,
  removeSession,
  upsertSession,
  type SessionRecord,
} from '../../src/store/session-store.js';

function makeSession(overrides: Partial<SessionRecord> & Pick<SessionRecord, 'name' | 'projectName' | 'role'>): SessionRecord {
  return {
    agentType: 'claude-code-sdk',
    runtimeType: 'transport',
    state: 'idle',
    label: overrides.name,
    cwd: '/tmp/test-project',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  } as SessionRecord;
}

describe('audit mode default-ON, tail placement, dispatch decoupling, and all-mode Brain-identical fallback', () => {
  const prevEngineEnv = process.env[TASK_PAIR_ENGINE_ENV];
  const createdSessions: string[] = [];

  afterEach(() => {
    setPairSessionCreationDepsForTests(undefined);
    for (const name of createdSessions.splice(0)) removeSession(name);
    if (prevEngineEnv === undefined) delete process.env[TASK_PAIR_ENGINE_ENV];
    else process.env[TASK_PAIR_ENGINE_ENV] = prevEngineEnv;
    vi.restoreAllMocks();
  });

  it('defaults audit mode to ON when unset while keeping explicit off/supervised false and legacy guard closed', () => {
    expect(isAuditModeEnabled(null)).toBe(true);
    expect(isAuditModeEnabled(undefined)).toBe(true);
    expect(isAuditModeEnabled({ mode: undefined as never })).toBe(true);
    expect(isAuditModeEnabled(SUPERVISION_MODE.SUPERVISED_AUDIT)).toBe(true);
    expect(isAuditModeEnabled({ mode: SUPERVISION_MODE.SUPERVISED_AUDIT })).toBe(true);
    expect(isAuditModeEnabled(SUPERVISION_MODE.OFF)).toBe(false);
    expect(isAuditModeEnabled({ mode: SUPERVISION_MODE.OFF })).toBe(false);
    expect(isAuditModeEnabled(SUPERVISION_MODE.SUPERVISED)).toBe(false);

    // Legacy automation guard MUST stay closed when snapshot is absent/off.
    expect(isAutomaticSupervisionEnabled(null)).toBe(false);
    expect(isAutomaticSupervisionEnabled(undefined)).toBe(false);
    expect(isAutomaticSupervisionEnabled({ mode: SUPERVISION_MODE.OFF })).toBe(false);

    // Explicit mode='off' persists across serialization round-trip so default-ON never bounces back.
    const persistedOff = buildTransportConfigWithSupervision({ keep: true }, { mode: SUPERVISION_MODE.OFF });
    const roundTripped = extractSessionSupervisionSnapshot(persistedOff);
    expect(roundTripped?.mode).toBe(SUPERVISION_MODE.OFF);
    expect(isAuditModeEnabled(roundTripped)).toBe(false);

    // Only null/undefined removes the supervision key.
    expect(buildTransportConfigWithSupervision({ keep: true }, null)).toEqual({ keep: true });
    expect(buildTransportConfigWithSupervision(null, null)).toBeNull();

    // Unconfigured and empty pools do not block enabling audit mode.
    expect(evaluateAutomaticSupervisionEnablement({ mode: SUPERVISION_MODE.SUPERVISED_AUDIT, executionPools: null }).ok).toBe(true);
    expect(evaluateAutomaticSupervisionEnablement({
      mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
      executionPools: {
        state: 'configured',
        primaryDevelopmentPool: { configs: [], controls: {} },
        economyTaskPool: { configs: [], controls: {} },
      },
    }).ok).toBe(true);
  });

  it('places the audit/delegation contract at the very end of sessionSystemText with byte-identical static prefix and exact identity span', async () => {
    const identityPrompt = '<imcodes-agent-identity>\n<user>\nkeep terse\n</user>\n</imcodes-agent-identity>';
    const baseInput = {
      sessionIdentity: { sessionName: 'deck_tail_brain', label: 'Brain', role: 'brain' as const },
      identityPrompt,
      taskPairEngine: 'pairs' as const,
      nonDeveloperMode: false,
      uiLocale: 'zh-CN',
      brainContractRegistered: false,
    };

    const onArtifact = await compileAgentContextArtifact({ ...baseInput, auditModeEnabled: true });
    const offArtifact = await compileAgentContextArtifact({ ...baseInput, auditModeEnabled: false });

    const onText = onArtifact.sessionSystemText!;
    const offText = offArtifact.sessionSystemText!;
    const onContract = buildBrainSupervisedWorkDelegationContract(undefined, { taskPairEngine: 'pairs' });
    const offContract = buildBrainManualOnlyDelegationContract(undefined, { taskPairEngine: 'pairs' });

    // Strictly at the very end of sessionSystemText.
    expect(onText.endsWith(onContract)).toBe(true);
    expect(offText.endsWith(offContract)).toBe(true);

    // Everything before the trailing contract is byte-for-byte identical (prefix cache safe).
    const onPrefix = onText.slice(0, onText.length - onContract.length);
    const offPrefix = offText.slice(0, offText.length - offContract.length);
    expect(onPrefix).toBe(offPrefix);

    // Identity span still slices the exact inner identity body after reordering.
    expect(onArtifact.sessionSystemTextIdentity).toBeDefined();
    const { start, end } = onArtifact.sessionSystemTextIdentity!;
    expect(onText.slice(start, end)).toBe('\n<user>\nkeep terse\n</user>\n');
    expect(offText.slice(offArtifact.sessionSystemTextIdentity!.start, offArtifact.sessionSystemTextIdentity!.end)).toBe('\n<user>\nkeep terse\n</user>\n');

    // Registered ref variant also stays at the tail and encodes auditMode.
    const refOff = await compileAgentContextArtifact({ ...baseInput, auditModeEnabled: false, brainContractRegistered: true });
    expect(refOff.sessionSystemText!.endsWith(buildBrainWorkDelegationContractRef(false, 'pairs'))).toBe(true);
    expect(JSON.parse(buildBrainWorkDelegationContractRef(false, 'pairs'))).toMatchObject({ auditMode: 'off' });
    expect(JSON.parse(buildBrainWorkDelegationContractRef(true, 'pairs'))).toMatchObject({ auditMode: 'on' });

    // All 4 runtime states keep identical static prefixes and encode (automaticSupervision, auditMode) independently.
    const stateMatrix = [
      { label: 'unset/null', automaticSupervisionEnabled: false, auditModeEnabled: true, expectedAuto: true, expectedAudit: 'on' },
      { label: 'supervised_audit', automaticSupervisionEnabled: true, auditModeEnabled: true, expectedAuto: true, expectedAudit: 'on' },
      { label: 'supervised', automaticSupervisionEnabled: true, auditModeEnabled: false, expectedAuto: true, expectedAudit: 'off' },
      { label: 'off', automaticSupervisionEnabled: false, auditModeEnabled: false, expectedAuto: false, expectedAudit: 'off' },
    ] as const;
    for (const row of stateMatrix) {
      const fullArt = await compileAgentContextArtifact({
        ...baseInput,
        automaticSupervisionEnabled: row.automaticSupervisionEnabled,
        auditModeEnabled: row.auditModeEnabled,
        brainContractRegistered: false,
      });
      const expectedFull = row.expectedAudit === 'on'
        ? buildBrainSupervisedWorkDelegationContract(undefined, { taskPairEngine: 'pairs' })
        : buildBrainManualOnlyDelegationContract(undefined, { taskPairEngine: 'pairs', automaticSupervision: row.expectedAuto });
      expect(fullArt.sessionSystemText!.endsWith(expectedFull), `${row.label} full`).toBe(true);
      expect(fullArt.sessionSystemText!.slice(0, fullArt.sessionSystemText!.length - expectedFull.length), `${row.label} prefix`).toBe(onPrefix);
      expect(JSON.parse(expectedFull), `${row.label} parsed`).toMatchObject({
        automaticSupervision: row.expectedAuto,
        auditMode: row.expectedAudit,
      });

      const refArt = await compileAgentContextArtifact({
        ...baseInput,
        automaticSupervisionEnabled: row.automaticSupervisionEnabled,
        auditModeEnabled: row.auditModeEnabled,
        brainContractRegistered: true,
      });
      const expectedRef = buildBrainWorkDelegationContractRef(row.expectedAuto, 'pairs', { auditModeEnabled: row.expectedAudit === 'on' });
      expect(refArt.sessionSystemText!.endsWith(expectedRef), `${row.label} ref`).toBe(true);
      expect(JSON.parse(expectedRef), `${row.label} ref parsed`).toMatchObject({
        automaticSupervision: row.expectedAuto,
        auditMode: row.expectedAudit,
      });
    }
  });

  it('decouples audit mode from task dispatch in engine state, contracts, and marker rules', () => {
    const project = 'auditdecouple';
    const brainName = `deck_${project}_brain`;
    createdSessions.push(brainName);

    // Unset snapshot -> pairs active.
    upsertSession(makeSession({ name: brainName, projectName: project, role: 'brain' }));
    expect(resolveTaskPairEngineState(project)).toBe('pairs');

    // Explicit mode='off' -> pairs still active.
    upsertSession(makeSession({
      name: brainName,
      projectName: project,
      role: 'brain',
      transportConfig: buildTransportConfigWithSupervision(null, { mode: SUPERVISION_MODE.OFF }),
    }));
    expect(resolveTaskPairEngineState(project)).toBe('pairs');

    // Non-developer off -> pairs still active.
    upsertSession(makeSession({
      name: brainName,
      projectName: project,
      role: 'brain',
      transportConfig: buildTransportConfigWithSupervision(null, {
        mode: SUPERVISION_MODE.OFF,
        nonDeveloperAutoCollaboration: 'off',
      }),
    }));
    expect(resolveTaskPairEngineState(project)).toBe('pairs');

    // Explicit rollback to legacy -> inert off.
    upsertSession(makeSession({
      name: brainName,
      projectName: project,
      role: 'brain',
      transportConfig: buildTransportConfigWithSupervision(null, {
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        pairEngine: 'legacy',
      }),
    }));
    expect(resolveTaskPairEngineState(project)).toBe('off');

    const offContract = JSON.parse(buildBrainManualOnlyDelegationContract(undefined, { taskPairEngine: 'pairs' }));
    expect(offContract).toMatchObject({
      auditMode: 'off',
      engine: 'pairs',
      smallTasks: 'brain_direct',
      defaultAuditor: 'none',
      auditSwitchEffect: 'controls_audit_mode_only_never_disables_pair_dispatch',
      fallbackChain: ['configured_pool', 'same_family_secondary', 'brain_identical_model'],
      automatic: { pair: 'allowed_default_pair_create', audit: 'none' },
    });

    const devMarker = buildTaskPairMarkerContract({ nonDeveloperMode: false });
    const nonDevMarker = buildTaskPairMarkerContract({ nonDeveloperMode: true });
    expect(devMarker).toContain('quick small tasks that finish right away are handled directly by Brain');
    expect(devMarker).toContain('auditor="none"');
    expect(devMarker).toContain('Brain-identical model fallback');
    expect(nonDevMarker).toContain('quick small tasks that finish right away are handled directly by Brain');
    expect(nonDevMarker).toContain('never task dispatch');
  });

  it('enables Brain-identical model fallback in Developer Mode for providers without secondary tier and economy-model Brains, while respecting pool > secondary > identical priority', async () => {
    const project = 'allmodefallback';
    const brainName = `deck_${project}_brain`;
    const brain = makeSession({
      name: brainName,
      projectName: project,
      role: 'brain',
      agentType: 'agy-sdk',
      activeModel: 'gemini-4-hydrogen-high',
      transportConfig: buildTransportConfigWithSupervision(null, { mode: SUPERVISION_MODE.SUPERVISED_AUDIT }),
    });
    createdSessions.push(brainName);
    upsertSession(brain);

    // 1. Developer Mode with a provider lacking secondary mapping (agy-sdk) still resolves Brain-identical fallback.
    expect(resolveBrainIdenticalProvisionConfig(brain)).toMatchObject({
      agentType: 'agy-sdk',
      model: 'gemini-4-hydrogen-high',
    });

    // 2. Brain running an economy/excluded model (e.g. haiku) also resolves Brain-identical fallback.
    const economyBrain = makeSession({
      name: brainName,
      projectName: project,
      role: 'brain',
      agentType: 'claude-code-sdk',
      activeModel: 'haiku',
    });
    expect(resolveBrainIdenticalProvisionConfig(economyBrain)).toMatchObject({
      agentType: 'claude-code-sdk',
      model: 'haiku',
    });

    // 3. No-pool candidate ordering prefers secondary over Brain-identical fallback.
    const secSub = makeSession({
      name: `deck_sub_${project}_sec`,
      projectName: project,
      role: 'worker',
      parentSession: brainName,
      agentType: 'claude-code-sdk',
      activeModel: 'sonnet',
    });
    const sameSub = makeSession({
      name: `deck_sub_${project}_same`,
      projectName: project,
      role: 'worker',
      parentSession: brainName,
      agentType: 'claude-code-sdk',
      activeModel: 'haiku',
    });
    createdSessions.push(secSub.name, sameSub.name);
    upsertSession(economyBrain);
    upsertSession(secSub);
    upsertSession(sameSub);
    const ranked = listTaskPairCandidates({
      brain: brainName,
      role: 'executor',
      pool: 'primary',
      exclude: new Set([brainName]),
    }, {
      listSessions: () => listSessions().filter((s) => s.projectName === project),
      getSession: (name) => listSessions().find((s) => s.name === name),
      hasPendingMessages: () => false,
      isWorking: () => false,
      nonDeveloperMode: false,
    });
    expect(ranked.map((s) => s.name)).toEqual([secSub.name, sameSub.name]);

    // 4. Developer Mode ensurePairSessions falls back to Brain-identical model when configured pool fails to launch,
    //    creating two distinct sub-sessions (executor != auditor).
    const poolBrain = makeSession({
      name: brainName,
      projectName: project,
      role: 'brain',
      agentType: 'agy-sdk',
      activeModel: 'gemini-4-hydrogen-high',
      transportConfig: buildTransportConfigWithSupervision(null, normalizeSessionSupervisionSnapshot({
        mode: SUPERVISION_MODE.SUPERVISED_AUDIT,
        executionPools: {
          state: 'configured',
          primaryDevelopmentPool: {
            configs: [{
              capabilityId: 'cap-fail',
              agentType: 'codex-sdk',
              providerFamily: 'openai',
              runtimeType: 'transport',
              model: 'gpt-5.6-sol',
            }],
            controls: {},
          },
          economyTaskPool: { configs: [], controls: {} },
        },
      })),
    });
    upsertSession(poolBrain);
    const attempts: Array<{ role: string; model: string }> = [];
    let seq = 0;
    const ensured = await ensurePairSessions({
      project,
      brain: brainName,
      taskId: 'tsk_fallback_dev',
      brief: '- [ ][ ] 1. Test fallback',
      nonDeveloperMode: false,
    } as never, {
      nonDeveloperMode: false,
      listSessions: () => [poolBrain],
      getSession: (name) => (name === brainName ? poolBrain : undefined),
      createSession: async (req) => {
        attempts.push({ role: req.metadata.role, model: req.config.model });
        if (req.config.model !== 'gemini-4-hydrogen-high') {
          return { ok: false, reason: 'launch_failed', detail: 'simulated outage' };
        }
        seq += 1;
        const createdName = `deck_sub_fallback_${seq}`;
        const rec = makeSession({
          name: createdName,
          projectName: project,
          role: 'worker',
          parentSession: brainName,
          agentType: req.config.agentType,
          activeModel: req.config.model,
        });
        return { ok: true, target: rec, created: true, live: true, announced: true };
      },
      stopSession: async () => true,
    });
    expect(ensured.ok).toBe(true);
    if (ensured.ok) {
      expect(ensured.executor).toBeTruthy();
      expect(ensured.auditor).toBeTruthy();
      expect(ensured.executor).not.toBe(ensured.auditor);
    }
    // Tried higher-tier configured pool model before falling back to Brain's own model.
    expect(attempts.some((a) => a.model !== 'gemini-4-hydrogen-high')).toBe(true);
    expect(attempts.filter((a) => a.model === 'gemini-4-hydrogen-high')).toHaveLength(2);
  });
});
