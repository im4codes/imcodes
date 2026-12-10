import { putTaskPairFixture } from '../helpers/task-pair-fixture.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  SEND_MCP_DISPATCH_FEATURE_FLAG,
  clearSendIdempotencyCacheForTests,
  dispatchCronSend,
  dispatchHookSend,
  dispatchSendMessage,
  dispatchSendStop,
  listSendTargets,
  reportImplementationNoProgressBlocker,
} from '../../src/daemon/send-tool.js';
import { isSendDispatchId, isSendMessageId } from '../../shared/send-message-id.js';
import { normalizeSessionSupervisionSnapshot } from '../../shared/supervision-config.js';
import { AGENT_DELEGATION_PURPOSES, buildAgentDelegationSenderLine } from '../../shared/agent-delegation.js';
import { getDelegationReplyStore } from '../../src/daemon/delegation-reply-store.js';
import {
  clearAllResend,
  drainResend,
  enqueueResend,
  getResendCount,
  getResendEntries,
  RESEND_DISPATCH_CONTROL,
} from '../../src/daemon/transport-resend-queue.js';
import {
  authorizeQueuedSupervisionHeartbeatDelivery,
  resolveQueuedSupervisionHeartbeatDelivery,
} from '../../src/daemon/supervision-participant-delivery.js';
import { getTransportQueueStore } from '../../src/daemon/transport-queue-store.js';
import { getSession, removeSession, upsertSession } from '../../src/store/session-store.js';
import {
  getSupervisionTaskRegistry,
  resetSupervisionTaskRegistryForTests,
} from '../../src/daemon/supervision-state-store.js';
import {
  createSupervisionMcpToolHandlers,
  type SupervisionRegistryPort,
} from '../../src/daemon/supervision-mcp-tools.js';
import { SUPERVISION_MCP_TOOLS } from '../../shared/supervision-mcp-tools.js';
import type { McpRuntimeCaller } from '../../src/daemon/memory-mcp-caller.js';
import { freezeSupervisionIntegrationBundle } from '../../src/daemon/supervision-integration-bundle.js';
import { SESSION_IDENTITY_SESSION_MAX_CHARS } from '../../shared/session-identity.js';
import { TaskPairStore, getTaskPairStore, setTaskPairStoreForTests } from '../../src/daemon/task-pairs/store.js';

function session(overrides: Partial<SessionRecord> & Pick<SessionRecord, 'name' | 'projectName' | 'role'>): SessionRecord {
  return {
    sessionInstanceId: `instance_${overrides.name.replace(/[^A-Za-z0-9_-]/g, '_')}`,
    runtimeEpoch: `epoch_${overrides.name.replace(/[^A-Za-z0-9_-]/g, '_')}`,
    agentType: 'codex',
    projectDir: `/work/${overrides.projectName}`,
    state: 'idle',
    restarts: 0,
    restartTimestamps: [],
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  } as SessionRecord;
}

const caller = {
  userId: 'user-1',
  sessionName: 'deck_alpha_brain',
  projectName: 'alpha',
  projectRoot: '/work/alpha',
};

describe('send-tool', () => {
  beforeEach(() => {
    clearSendIdempotencyCacheForTests();
    vi.clearAllMocks();
  });

  it('lists only caller project siblings with safe fields', () => {
    const result = listSendTargets(caller, {}, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Brain' }),
        session({
          name: 'deck_alpha_w1',
          projectName: 'alpha',
          role: 'w1',
          label: 'Coder',
          agentType: 'codex',
          updatedAt: 20,
          requestedModel: 'gpt-5.4',
          modelDisplay: 'gpt-5.4-display',
          activeModel: 'gpt-5.6',
        }),
        session({ name: 'deck_beta_w1', projectName: 'beta', role: 'w1', label: 'Other', projectDir: '/work/beta' }),
      ],
    });

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('expected ok');
    expect(result.items).toEqual([
      {
        target: 'deck_alpha_w1',
        label: 'Coder',
        sessionName: 'deck_alpha_w1',
        role: 'w1',
        agentType: 'codex',
        model: 'gpt-5.6',
        activeModel: 'gpt-5.6',
        requestedModel: 'gpt-5.4',
        modelDisplay: 'gpt-5.4-display',
        status: 'idle',
        lastActiveAt: 20,
        // Delegation-eligibility projection required by the published contract.
        providerFamily: 'openai',
        availability: 'ready',
        limitGroup: 'codex',
        replyCapable: true,
      },
    ]);
    expect(result.items[0]).not.toHaveProperty('projectDir');
  });

  it('does not mint an unnamed pair when Brain messages an auditor just removed from an open pair', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    const brain = session({
      name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain',
      transportConfig: { supervision: { mode: 'supervised_audit' } },
    });
    const removedAuditor = session({ name: 'deck_alpha_old_auditor', projectName: 'alpha', role: 'w1' });
    const currentAuditor = session({ name: 'deck_alpha_current_auditor', projectName: 'alpha', role: 'w2' });
    putTaskPairFixture(getTaskPairStore(), 'alpha', {
      taskId: 'pair-with-removed-auditor', brain: brain.name, executor: 'deck_alpha_executor',
      auditor: currentAuditor.name, status: 'in_audit', flags: [], flagSides: {}, round: 1,
      blocking: ['P0'], previousAuditors: [removedAuditor.name], capCounts: {}, capRound: 0,
      createdAt: 1, updatedAt: 1,
    });
    const dispatchMessage = vi.fn().mockResolvedValue('delivered');
    try {
      const result = await dispatchSendMessage({ ...caller, sessionName: brain.name }, {
        target: removedAuditor.name, message: 'handoff context only',
      }, {
        listSessions: () => [brain, removedAuditor, currentAuditor], dispatchMessage,
      });
      expect(result).toMatchObject({ status: 'accepted' });
      expect(result).not.toHaveProperty('taskId');
      expect(getTaskPairStore().listActivePairs('alpha')).toHaveLength(1);
    } finally {
      setTaskPairStoreForTests(undefined);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('keeps a plain post-completion note as ordinary correspondence instead of minting a new pair', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    const brain = session({
      name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain',
      transportConfig: { supervision: { mode: 'supervised_audit' } },
    });
    const executor = session({ name: 'deck_alpha_executor', projectName: 'alpha', role: 'w1' });
    putTaskPairFixture(getTaskPairStore(), 'alpha', {
      taskId: 'already-done', brain: brain.name, executor: executor.name, auditor: 'none',
      status: 'done', flags: [], flagSides: {}, round: 1, blocking: ['P0'],
      previousAuditors: [], capCounts: {}, capRound: 0, createdAt: 1, updatedAt: 1,
    });
    const dispatchMessage = vi.fn().mockResolvedValue('delivered');
    try {
      const result = await dispatchSendMessage({ ...caller, sessionName: brain.name }, {
        target: executor.name, message: 'The prior task is complete; thanks.',
      }, {
        listSessions: () => [brain, executor], dispatchMessage,
      });
      expect(result).toMatchObject({ status: 'accepted' });
      expect(result).not.toHaveProperty('taskId');
      expect(getTaskPairStore().listPairs('alpha')).toHaveLength(1);
    } finally {
      setTaskPairStoreForTests(undefined);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('settles resumePending immediately when Brain sends a direct message to the active executor even in mode=off pairs projects', async () => {
    const previousEngine = process.env.IMCODES_SUPERVISION_ENGINE;
    process.env.IMCODES_SUPERVISION_ENGINE = 'pairs';
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    const brain = session({
      name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain',
      transportConfig: { supervision: { mode: 'off' } },
    });
    const executor = session({ name: 'deck_alpha_executor', projectName: 'alpha', role: 'w1', state: 'running' });
    const since = Date.now() - 1000;
    putTaskPairFixture(getTaskPairStore(), 'alpha', {
      taskId: 'resuming-direct-send', brain: brain.name, executor: executor.name, auditor: 'none',
      status: 'working', flags: [], flagSides: {}, round: 0, blocking: ['P0'],
      previousAuditors: [], capCounts: {}, capRound: 0, createdAt: since - 1000, updatedAt: since,
      scheduling: { epoch: 2, manual: false, dependsOn: [], resumePending: true, since, writer: brain.name },
    });
    const dispatchMessage = vi.fn().mockResolvedValue('delivered');
    try {
      const result = await dispatchSendMessage({ ...caller, sessionName: brain.name }, {
        target: executor.name, message: 'Continue with the updated brief.',
      }, {
        listSessions: () => [brain, executor], dispatchMessage,
      });
      expect(result).toMatchObject({ status: 'accepted' });
      expect(result).not.toHaveProperty('taskId');
      const updated = getTaskPairStore().getPair('alpha', 'resuming-direct-send')?.state;
      expect(updated?.scheduling?.resumePending).toBe(false);
      expect(updated?.scheduling?.resumedAt).toBeTypeOf('number');
    } finally {
      setTaskPairStoreForTests(undefined);
      if (previousEngine === undefined) delete process.env.IMCODES_SUPERVISION_ENGINE;
      else process.env.IMCODES_SUPERVISION_ENGINE = previousEngine;
    }
  });

  it('surfaces the caller project\'s current supervision mode and auto-audit flag', () => {
    const enabledSnapshot = normalizeSessionSupervisionSnapshot({
      mode: 'supervised_audit',
      backend: 'codex-sdk',
      model: 'gpt-5.3-codex-spark',
    });
    const enabled = listSendTargets(caller, {}, {
      listSessions: () => [
        session({
          name: 'deck_alpha_brain',
          projectName: 'alpha',
          role: 'brain',
          transportConfig: { supervision: enabledSnapshot },
        }),
      ],
    });
    expect(enabled.status).toBe('ok');
    if (enabled.status !== 'ok') throw new Error('expected ok');
    expect(enabled.supervisionMode).toBe('supervised_audit');
    expect(enabled.autoAudit).toBe(true);

    const disabled = listSendTargets(caller, {}, {
      listSessions: () => [
        session({
          name: 'deck_alpha_brain',
          projectName: 'alpha',
          role: 'brain',
          transportConfig: { supervision: { mode: 'off' } },
        }),
      ],
    });
    expect(disabled.status).toBe('ok');
    if (disabled.status !== 'ok') throw new Error('expected ok');
    expect(disabled.supervisionMode).toBe('off');
    expect(disabled.autoAudit).toBe(false);

    // No Brain session at all (or no supervision configured yet) still
    // answers with the fail-closed default instead of an absent field.
    const noBrain = listSendTargets(caller, {}, {
      listSessions: () => [
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1' }),
      ],
    });
    expect(noBrain.status).toBe('ok');
    if (noBrain.status !== 'ok') throw new Error('expected ok');
    expect(noBrain.supervisionMode).toBe('off');
    expect(noBrain.autoAudit).toBe(false);
  });

  it('lists and filters by concrete model metadata', () => {
    const result = listSendTargets(caller, { query: 'qwen3-coder' }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder', agentType: 'codex-sdk', activeModel: 'gpt-5.6' }),
        session({ name: 'deck_alpha_w2', projectName: 'alpha', role: 'w2', label: 'Qwen', agentType: 'qwen', qwenModel: 'qwen3-coder-plus' }),
      ],
    });

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('expected ok');
    expect(result.items).toEqual([expect.objectContaining({
      target: 'deck_alpha_w2',
      agentType: 'qwen',
      model: 'qwen3-coder-plus',
      qwenModel: 'qwen3-coder-plus',
    })]);
  });

  it('hides unlabelled legacy project workers from discovery and ordinary sends', async () => {
    const hiddenWorker = session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1' });
    const visibleSub = session({
      name: 'deck_sub_cc1',
      projectName: 'alpha',
      role: 'w1',
      label: 'CC1',
      parentSession: 'deck_alpha_brain',
      userCreated: true,
    });
    const sessions = [
      session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
      hiddenWorker,
      visibleSub,
    ];
    const listed = listSendTargets(caller, {}, { listSessions: () => sessions });
    expect(listed.status).toBe('ok');
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.items.map((item) => item.sessionName)).toEqual(['deck_sub_cc1']);

    await expect(dispatchSendMessage(caller, {
      target: 'deck_alpha_w1',
      message: 'must not reach a hidden target',
    }, { listSessions: () => sessions })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
  });

  it('rejects unscoped list and disabled list without target lookup', () => {
    const listSessions = vi.fn(() => []);

    expect(listSendTargets({ ...caller, sessionName: null }, {}, { listSessions }).status).toBe('error');
    expect(listSendTargets(caller, {}, { listSessions, isDispatchEnabled: () => false })).toEqual({
      status: 'disabled',
      reason: 'feature_disabled',
      disabledFlag: SEND_MCP_DISPATCH_FEATURE_FLAG,
      items: [],
    });
    expect(listSessions).not.toHaveBeenCalled();
  });

  it('dispatches to a sibling and returns shared ids', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const result = await dispatchSendMessage(caller, { target: 'Coder', message: 'hello' }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
      dispatchMessage,
    });

    expect(result).toMatchObject({ status: 'accepted' });
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(isSendDispatchId(result.dispatchId)).toBe(true);
    expect(isSendMessageId(result.messageId)).toBe(true);
    expect(result.deliveries).toHaveLength(1);
    expect(dispatchMessage).toHaveBeenCalledTimes(1);
    expect(dispatchMessage.mock.calls[0][1]).toBe(`${buildAgentDelegationSenderLine('deck_alpha_brain')}\n\nhello`);
    expect(dispatchMessage.mock.calls[0][2]).toMatchObject({ deliveryMode: 'append' });
  });

  it('names the executor on the receipt so a dispatch id needs no second lookup', async () => {
    // The whole point: a caller holding `send_dispatch_…` should be able to say
    // which session, model and provider ran it without fetching a task object
    // and reasoning over it.
    const dispatchMessage = vi.fn().mockResolvedValue('delivered');
    const result = await dispatchSendMessage(caller, { target: 'Coder', message: 'hello' }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({
          name: 'deck_alpha_w1',
          projectName: 'alpha',
          role: 'w1',
          label: 'Coder',
          agentType: 'claude-code-sdk',
          activeModel: 'claude-opus-5',
        }),
      ],
      dispatchMessage,
    });

    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.deliveries[0]?.execution).toMatchObject({
      sessionName: 'deck_alpha_w1',
      label: 'Coder',
      agentType: 'claude-code-sdk',
      model: 'claude-opus-5',
      source: 'live',
    });
    // An unbound send has no lane, and a guessed one would be worse than none.
    expect(result.deliveries[0]?.execution).not.toHaveProperty('pool');
  });

  it('lets only the unique live Brain replace a drifted persisted binding for an exact target', async () => {
    // The user's Brain-authority contract deliberately changed the old rule:
    // an exact manual Brain send is now a SAME-assignment rebind, while an
    // ordinary participant still observes the persisted admission binding and
    // cannot mutate it merely because a same-name runtime reports differently.
    resetSupervisionTaskRegistryForTests();
    // Assignment provisioning realpaths the project, so this needs a real dir.
    const projectRoot = await realpath(await mkdtemp(join(tmpdir(), 'imcodes-send-exec-')));
    execFileSync('git', ['init', '-q'], { cwd: projectRoot });
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@e',
        GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@e',
      },
    });
    const registry = getSupervisionTaskRegistry();
    const target = session({
      name: 'deck_alpha_w1',
      projectName: 'alpha',
      role: 'w1',
      label: 'Coder',
      agentType: 'codex-sdk',
      runtimeType: 'transport',
      activeModel: 'gpt-5.6-live',
      projectDir: projectRoot,
    } as never);
    // The pool gate admits the target on its LIVE identity; the binding below
    // records something else, which is exactly the drift under test.
    const brain = session({
      name: 'deck_alpha_brain',
      projectName: 'alpha',
      role: 'brain',
      projectDir: projectRoot,
      transportConfig: {
        supervision: {
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: {
              configs: [{
                agentType: 'codex-sdk',
                providerFamily: 'openai',
                runtimeType: 'transport',
                model: 'gpt-5.6-live',
                capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6-live',
              }],
              controls: {},
            },
            economyTaskPool: { configs: [], controls: {} },
          },
          mode: 'supervised_audit',
          backend: 'codex-sdk',
          model: 'gpt-5.3-codex-spark',
          timeoutMs: 12_000,
          promptVersion: 'supervision_decision_v1',
          maxParseRetries: 1,
          maxAuditLoops: 2,
          taskRunPromptVersion: 'task_run_status_v1',
        },
      },
    } as never);
    const taskId = 'tsk_binding_precedence';
    const assignmentId = 'asg_binding_precedence';
    expect(registry.createOrGet({
      taskId, projectName: 'alpha', objective: 'binding outranks live', classification: 'independent_top_level',
    }).ok).toBe(true);
    // The caller must authoritatively participate; project + role is not
    // ownership. This is the coordinator side of the same task.
    expect(registry.createAssignment({
      assignmentId: `${assignmentId}-coordinator`,
      taskId,
      role: 'coordinator',
      scopeFiles: [],
      identity: {
        sessionName: brain.name,
        sessionInstanceId: brain.sessionInstanceId,
        runtimeEpoch: brain.runtimeEpoch,
        agentType: brain.agentType,
        providerFamily: 'openai',
      },
    }).ok).toBe(true);
    expect(registry.createAssignment({
      assignmentId,
      taskId,
      role: 'implementer',
      scopeFiles: [],
      identity: {
        sessionName: target.name,
        sessionInstanceId: target.sessionInstanceId,
        runtimeEpoch: target.runtimeEpoch,
        agentType: target.agentType,
        providerFamily: 'openai',
      },
      executionBinding: {
        pool: 'primary',
        origin: 'configured',
        requested: {
          capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:opus',
          agentType: 'claude-code-sdk',
          providerFamily: 'anthropic',
          runtimeType: 'transport',
          model: 'opus',
        },
        actual: {
          sessionName: target.name,
          sessionInstanceId: target.sessionInstanceId,
          runtimeEpoch: target.runtimeEpoch,
          agentType: 'claude-code-sdk',
          providerFamily: 'anthropic',
          runtimeType: 'transport',
          model: 'claude-opus-5-admitted',
        },
      },
    }).ok).toBe(true);
    const participant = session({
      name: 'deck_alpha_participant', projectName: 'alpha', role: 'w2', label: 'Participant',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6-live', projectDir: projectRoot,
    } as never);
    expect(registry.createAssignment({
      assignmentId: `${assignmentId}-participant`, taskId, role: 'coordinator', required: false, scopeFiles: [],
      identity: {
        sessionName: participant.name, sessionInstanceId: participant.sessionInstanceId!,
        runtimeEpoch: participant.runtimeEpoch!, agentType: participant.agentType, providerFamily: 'openai',
      },
    }).ok).toBe(true);

    const participantResult = await dispatchSendMessage({
      ...caller, sessionName: participant.name, projectRoot,
    }, {
      target: target.name,
      message: 'ordinary participant cannot replace execution authority',
      task: { taskId, assignmentId, executionPool: 'primary' },
    }, {
      listSessions: () => [brain, participant, target],
      dispatchMessage: vi.fn().mockResolvedValue('delivered'),
    });
    expect(participantResult).toMatchObject({ status: 'accepted' });
    if (participantResult.status !== 'accepted') throw new Error('expected participant delivery');
    expect(participantResult.deliveries[0]?.execution).toMatchObject({
      agentType: 'claude-code-sdk', providerFamily: 'anthropic', model: 'claude-opus-5-admitted',
      source: 'assignment',
    });
    expect(registry.getAssignment(assignmentId)?.executionBinding?.origin).toBe('configured');

    const result = await dispatchSendMessage({ ...caller, projectRoot }, {
      target: 'Coder',
      message: 'continue',
      task: { taskId, assignmentId, executionPool: 'primary' },
    }, {
      listSessions: () => [brain, participant, target],
      dispatchMessage: vi.fn().mockResolvedValue('delivered'),
    });

    if (result.status !== 'accepted') throw new Error(`expected accepted, got ${JSON.stringify(result)}`);
    const execution = result.deliveries[0]?.execution;
    // The exact unique Brain explicitly selected this live target, so the same
    // assignment now records the current runtime as a manual authority change.
    expect(execution).toMatchObject({
      sessionName: 'deck_alpha_w1',
      agentType: 'codex-sdk',
      providerFamily: 'openai',
      model: 'gpt-5.6-live',
      pool: 'primary',
      source: 'assignment',
    });
    expect(registry.getAssignment(assignmentId)?.executionBinding).toMatchObject({
      origin: 'manual', actual: { sessionName: target.name, agentType: 'codex-sdk', providerFamily: 'openai' },
    });
    resetSupervisionTaskRegistryForTests();
  });

  it('lets only the unique live Brain replace an exact assignment binding that names another session', async () => {
    resetSupervisionTaskRegistryForTests();
    const registry = getSupervisionTaskRegistry();
    const target = session({
      name: 'deck_alpha_rebound_auditor', projectName: 'alpha', role: 'w1', label: 'Auditor',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6',
    } as never);
    const brain = session({
      name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6',
      transportConfig: {
        supervision: {
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: {
              configs: [{
                agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6',
                capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
              }],
              controls: {},
            },
            economyTaskPool: { configs: [], controls: {} },
          },
          mode: 'supervised_audit', backend: 'codex-sdk', model: 'gpt-5.6', timeoutMs: 12_000,
          promptVersion: 'supervision_decision_v1', maxParseRetries: 1, maxAuditLoops: 2,
          taskRunPromptVersion: 'task_run_status_v1',
        },
      },
    } as never);
    const taskId = 'tsk_stale_execution_target';
    const assignmentId = 'asg_stale_execution_target';
    expect(registry.createOrGet({
      taskId, projectName: 'alpha', classification: 'independent_top_level', objective: 'fail closed',
    })).toMatchObject({ ok: true });
    expect(registry.createAssignment({
      assignmentId: `${assignmentId}-coordinator`, taskId, role: 'coordinator', scopeFiles: [],
      identity: {
        sessionName: brain.name, sessionInstanceId: brain.sessionInstanceId!, runtimeEpoch: brain.runtimeEpoch!,
        agentType: brain.agentType, providerFamily: 'openai',
      },
    })).toMatchObject({ ok: true });
    expect(registry.createAssignment({
      assignmentId, taskId, role: 'implementer', scopeFiles: [],
      identity: {
        sessionName: target.name, sessionInstanceId: target.sessionInstanceId!, runtimeEpoch: target.runtimeEpoch!,
        agentType: target.agentType, providerFamily: 'openai',
      },
      executionBinding: {
        pool: 'primary', origin: 'reused',
        requested: {
          capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
          agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6',
        },
        actual: {
          sessionName: 'deck_alpha_old_openai_auditor', sessionInstanceId: 'old-instance', runtimeEpoch: 'old-epoch',
          agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6',
        },
      },
    })).toMatchObject({ ok: true });
    const participant = session({
      name: 'deck_alpha_participant', projectName: 'alpha', role: 'w2', label: 'Participant',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6',
    } as never);
    expect(registry.createAssignment({
      assignmentId: `${assignmentId}-participant`, taskId, role: 'coordinator', required: false, scopeFiles: [],
      identity: {
        sessionName: participant.name, sessionInstanceId: participant.sessionInstanceId!,
        runtimeEpoch: participant.runtimeEpoch!, agentType: participant.agentType, providerFamily: 'openai',
      },
    })).toMatchObject({ ok: true });
    const dispatchMessage = vi.fn();
    try {
      await expect(dispatchSendMessage({ ...caller, sessionName: participant.name }, {
        target: target.name, message: 'must not follow stale binding',
        task: { taskId, assignmentId, executionPool: 'primary' },
      }, {
        listSessions: () => [brain, participant, target], dispatchMessage,
        ensureSupervisionAssignmentWorktree: async () => ({
          ok: true, worktreePath: '/work/alpha/asg', baseRevision: 'a'.repeat(40), created: false,
        }),
      })).resolves.toMatchObject({
        status: 'error', reason: 'identity_rejected',
        error: 'task assignment execution binding conflicts with exact target; authoritative rebind required',
      });
      expect(dispatchMessage).not.toHaveBeenCalled();

      // The explicit user contract changes this only for the unique live
      // project Brain: it may rebind the exact assignment in place.
      await expect(dispatchSendMessage(caller, {
        target: target.name, message: 'authoritative exact target replacement',
        task: { taskId, assignmentId, executionPool: 'primary' },
      }, {
        listSessions: () => [brain, participant, target], dispatchMessage,
        ensureSupervisionAssignmentWorktree: async () => ({
          ok: true, worktreePath: '/work/alpha/asg', baseRevision: 'a'.repeat(40), created: false,
        }),
      })).resolves.toMatchObject({ status: 'accepted', taskId, assignmentId });
      expect(dispatchMessage).toHaveBeenCalledOnce();
      expect(registry.getAssignment(assignmentId)?.executionBinding).toMatchObject({
        origin: 'manual', actual: { sessionName: target.name },
      });
    } finally {
      resetSupervisionTaskRegistryForTests();
    }
  });

  it('atomically refreshes recovered identity, execution binding, and provisioning before SAME assignment continuation', async () => {
    resetSupervisionTaskRegistryForTests();
    const registry = getSupervisionTaskRegistry();
    const taskId = 'tsk_recovered_execution_target';
    const assignmentId = 'asg_recovered_execution_target';
    const coordinatorAssignmentId = `${assignmentId}-coordinator`;
    const brain = session({
      name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Brain',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6',
      transportConfig: {
        supervision: {
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: {
              configs: [{
                agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6',
                capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
              }],
              controls: {},
            },
            economyTaskPool: { configs: [], controls: {} },
          },
          mode: 'supervised_audit', backend: 'codex-sdk', model: 'gpt-5.6', timeoutMs: 12_000,
          promptVersion: 'supervision_decision_v1', maxParseRetries: 1, maxAuditLoops: 2,
          taskRunPromptVersion: 'task_run_status_v1',
        },
      },
    } as never);
    const oldWorker = session({
      name: 'deck_alpha_old_cc', projectName: 'alpha', role: 'w1', label: 'Old CC',
      agentType: 'claude-code-sdk', runtimeType: 'transport', activeModel: 'opus',
    } as never);
    const worker = session({
      name: 'deck_alpha_recovered_cx', projectName: 'alpha', role: 'w1', label: 'Recovered Cx',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6',
    } as never);
    const oldConfig = {
      capabilityId: 'supervision-exec-v1:transport:claude-code-sdk:anthropic:opus',
      agentType: 'claude-code-sdk', providerFamily: 'anthropic', runtimeType: 'transport' as const, model: 'opus',
    };
    const replacementConfig = {
      capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
      agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport' as const, model: 'gpt-5.6',
    };
    const replacementBinding = {
      pool: 'primary' as const,
      requested: replacementConfig,
      actual: {
        sessionName: worker.name, sessionInstanceId: worker.sessionInstanceId!, runtimeEpoch: worker.runtimeEpoch!,
        agentType: worker.agentType, providerFamily: 'openai', runtimeType: 'transport' as const, model: 'gpt-5.6',
      },
      origin: 'reused' as const,
    };
    const replacementIdentity = {
      sessionName: worker.name,
      sessionInstanceId: worker.sessionInstanceId!,
      runtimeEpoch: worker.runtimeEpoch!,
      agentType: worker.agentType,
      providerFamily: 'openai',
    };
    const replacementProvisioning = {
      selectedPool: 'primary' as const,
      selectedConfig: replacementConfig,
      origin: 'reused' as const,
    };
    const r1 = 'execution-authority-r1';
    expect(registry.createOrGet({
      taskId, projectName: 'alpha', classification: 'independent_top_level', objective: 'recover exact owner',
      currentRevision: r1,
    })).toMatchObject({ ok: true });
    expect(registry.createAssignment({
      assignmentId: coordinatorAssignmentId, taskId, role: 'coordinator', required: false, scopeFiles: [],
      identity: {
        sessionName: brain.name, sessionInstanceId: brain.sessionInstanceId!, runtimeEpoch: brain.runtimeEpoch!,
        agentType: brain.agentType, providerFamily: 'openai',
      },
    })).toMatchObject({ ok: true });
    expect(registry.createAssignment({
      assignmentId, taskId, role: 'implementer', scopeFiles: ['authority.txt'], auditRevision: r1,
      identity: {
        sessionName: oldWorker.name, sessionInstanceId: oldWorker.sessionInstanceId!, runtimeEpoch: oldWorker.runtimeEpoch!,
        agentType: oldWorker.agentType, providerFamily: 'anthropic',
      },
      executionBinding: {
        pool: 'primary', origin: 'spawned', requested: oldConfig,
        actual: {
          sessionName: oldWorker.name, sessionInstanceId: oldWorker.sessionInstanceId!, runtimeEpoch: oldWorker.runtimeEpoch!,
          agentType: oldWorker.agentType, providerFamily: 'anthropic', runtimeType: 'transport', model: 'opus',
        },
      },
      provisioning: {
        selectedPool: 'primary', selectedConfig: oldConfig, origin: 'spawned',
        provisionAttemptId: 'old-provision-attempt', createdSessionName: oldWorker.name,
      },
    })).toMatchObject({ ok: true });
    expect(registry.applyTaskIntent({
      taskId, assignmentId, intent: 'start', toStatus: 'implementing',
    })).toMatchObject({ ok: true });
    const bundleSource = await realpath(await mkdtemp(join(tmpdir(), 'imcodes-recovery-authority-')));
    await writeFile(join(bundleSource, 'authority.txt'), 'r1 frozen authority\n');
    const frozen = freezeSupervisionIntegrationBundle({
      taskId, assignmentId, revision: r1,
      scopeFiles: ['authority.txt'],
      snapshot: {
        worktreePath: bundleSource,
        headSha: 'a'.repeat(40),
        files: [{
          path: 'authority.txt',
          sha256: createHash('sha256').update('r1 frozen authority\n').digest('hex'),
        }],
        stagedPaths: [], conflictedPaths: [], untrackedPaths: [],
      },
      bundleRoot: join(bundleSource, 'bundles'),
    });
    if (!frozen.ok) throw new Error(frozen.reason);
    expect(registry.bindIntegrationBundle({
      taskId, assignmentId,
      identity: registry.getAssignment(assignmentId)!.identity,
      revision: r1, bundle: frozen.bundle,
    })).toMatchObject({ ok: true });
    const expectedGeneration = registry.getAssignment(assignmentId)!.generation;

    const registryPort = {
      getStatus: (id: string) => registry.get(id)?.status,
      applyIntent: (input: Parameters<typeof registry.applyTaskIntent>[0]) => registry.applyTaskIntent(input),
      list: (filter: Parameters<typeof registry.list>[0]) => registry.list(filter) as never,
      get: (id: string) => registry.get(id) as never,
      recover: (input: Parameters<typeof registry.recoverTask>[0]) => registry.recoverTask(input),
      coordinateTaskAssignment: (input: Parameters<typeof registry.coordinateTaskAssignment>[0]) => (
        registry.coordinateTaskAssignment(input)
      ),
      housekeeping: (input: Parameters<typeof registry.housekeeping>[0]) => registry.housekeeping(input),
    } as unknown as SupervisionRegistryPort;
    const resolveIdentity = (name: string) => name === worker.name ? {
      sessionName: worker.name, sessionInstanceId: worker.sessionInstanceId!, runtimeEpoch: worker.runtimeEpoch!,
      agentType: worker.agentType, providerFamily: 'openai', projectName: 'alpha',
    } : name === brain.name ? {
      sessionName: brain.name, sessionInstanceId: brain.sessionInstanceId!, runtimeEpoch: brain.runtimeEpoch!,
      agentType: brain.agentType, providerFamily: 'openai', projectName: 'alpha',
    } : undefined;
    const brainCaller = {
      userId: 'user-1', sessionName: brain.name, projectName: 'alpha', transport: 'stdio',
    } as McpRuntimeCaller;
    const withoutBindingResolver = createSupervisionMcpToolHandlers(brainCaller, {
      registry: registryPort,
      isProjectBrain: () => true,
      resolveSessionIdentity: resolveIdentity,
    });
    const brainHandlers = createSupervisionMcpToolHandlers(brainCaller, {
      registry: registryPort,
      isProjectBrain: () => true,
      resolveSessionIdentity: resolveIdentity,
      resolveAuditorRecoveryBinding: (name) => name === worker.name ? replacementBinding : undefined,
    });
    const nonBrainHandlers = createSupervisionMcpToolHandlers({
      userId: 'user-1', sessionName: oldWorker.name, projectName: 'alpha', transport: 'stdio',
    } as McpRuntimeCaller, {
      registry: registryPort,
      isProjectBrain: () => false,
      resolveSessionIdentity: resolveIdentity,
      resolveAuditorRecoveryBinding: (name) => name === worker.name ? replacementBinding : undefined,
    });
    // Models the same-named coordinator when the daemon cannot prove it is the
    // unique live top-level Brain (for example, two live Brain candidates).
    const ambiguousBrainHandlers = createSupervisionMcpToolHandlers(brainCaller, {
      registry: registryPort,
      isProjectBrain: () => false,
      resolveSessionIdentity: resolveIdentity,
      resolveAuditorRecoveryBinding: (name) => name === worker.name ? replacementBinding : undefined,
    });
    const recoveryRequest = {
      taskId, assignmentId, taskStatus: 'delegated', assignmentStatus: 'delegated',
      leaseAction: 'renew', rebindSessionName: worker.name,
      expectedRevision: r1, expectedGeneration,
      evidenceManifestSha256: frozen.bundle.manifestSha256,
      idempotencyKey: 'recover-execution-target-once', reason: 'replace unavailable Claude owner with live Codex owner',
    } as const;
    try {
      const authoritySnapshot = () => JSON.stringify({
        task: registry.get(taskId),
        events: registry.listEvents(taskId),
      });
      const storeRecoveryBase = {
        taskId,
        assignmentId,
        leaseAction: 'renew' as const,
        identity: replacementIdentity,
        expectedRevision: r1,
        expectedGeneration,
        evidenceManifestSha256: frozen.bundle.manifestSha256,
      };

      const beforeBindingWithoutProvisioning = authoritySnapshot();
      expect(registry.coordinateTaskAssignment({
        taskId,
        assignmentId: coordinatorAssignmentId,
        leaseAction: 'renew',
        identity: replacementIdentity,
        executionBinding: replacementBinding,
        idempotencyKey: 'reject-binding-without-provisioning',
        reason: 'execution authority must be replaced atomically',
      })).toMatchObject({ ok: false, reason: 'invalid' });
      expect(authoritySnapshot()).toBe(beforeBindingWithoutProvisioning);

      const beforeAuthorityWithoutIdentity = authoritySnapshot();
      expect(registry.coordinateTaskAssignment({
        taskId,
        assignmentId: coordinatorAssignmentId,
        leaseAction: 'renew',
        executionBinding: replacementBinding,
        provisioning: replacementProvisioning,
        idempotencyKey: 'reject-authority-without-identity',
        reason: 'execution authority requires the exact runtime identity',
      })).toMatchObject({ ok: false, reason: 'invalid' });
      expect(authoritySnapshot()).toBe(beforeAuthorityWithoutIdentity);

      const contradictoryAuthority = [
        {
          label: 'selected pool contradicts the execution binding',
          executionBinding: replacementBinding,
          provisioning: { ...replacementProvisioning, selectedPool: 'economy' as const },
        },
        {
          label: 'recovered provisioning claims a spawned origin',
          executionBinding: replacementBinding,
          provisioning: { ...replacementProvisioning, origin: 'spawned' as const },
        },
        {
          label: 'recovered provisioning retains a provision attempt',
          executionBinding: replacementBinding,
          provisioning: { ...replacementProvisioning, provisionAttemptId: 'stale-attempt' },
        },
      ];
      for (const [index, contradiction] of contradictoryAuthority.entries()) {
        const before = authoritySnapshot();
        expect(registry.coordinateTaskAssignment({
          ...storeRecoveryBase,
          executionBinding: contradiction.executionBinding,
          provisioning: contradiction.provisioning,
          idempotencyKey: `reject-contradictory-authority-${index}`,
          reason: contradiction.label,
        })).toMatchObject({ ok: false, reason: 'invalid' });
        expect(authoritySnapshot()).toBe(before);
      }

      const beforeFencedCoordinationWithoutRebind = authoritySnapshot();
      await expect(brainHandlers[SUPERVISION_MCP_TOOLS.RECOVER]({
        taskId,
        assignmentId,
        taskStatus: 'delegated',
        assignmentStatus: 'delegated',
        leaseAction: 'renew',
        expectedRevision: r1,
        expectedGeneration,
        evidenceManifestSha256: frozen.bundle.manifestSha256,
        idempotencyKey: 'reject-fenced-coordination-without-rebind',
        reason: 'revision fences are valid only for an execution-authority rebind',
      })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
      expect(authoritySnapshot()).toBe(beforeFencedCoordinationWithoutRebind);

      const staleFenceRequest = {
        ...recoveryRequest,
        expectedGeneration: expectedGeneration + 1,
        idempotencyKey: 'brain-overrides-stale-r1-generation',
        reason: 'authoritative Brain replaces the exact target despite stale advisory CAS',
      } as const;
      const beforeGenerationMismatch = JSON.stringify(registry.get(taskId));
      await expect(nonBrainHandlers[SUPERVISION_MCP_TOOLS.RECOVER](staleFenceRequest))
        .resolves.toMatchObject({ status: 'error', reason: 'forbidden' });
      await expect(ambiguousBrainHandlers[SUPERVISION_MCP_TOOLS.RECOVER](staleFenceRequest))
        .resolves.toMatchObject({ status: 'error', reason: 'conflicting_replay' });
      expect(JSON.stringify(registry.get(taskId))).toBe(beforeGenerationMismatch);
      // Explicit contract change: only the unique live project Brain may treat
      // revision/generation as advisory while changing task control authority.
      await expect(brainHandlers[SUPERVISION_MCP_TOOLS.RECOVER](staleFenceRequest))
        .resolves.toMatchObject({ status: 'ok', taskId, assignmentId, replay: false });

      const beforeEvidenceMismatch = JSON.stringify(registry.get(taskId));
      await expect(brainHandlers[SUPERVISION_MCP_TOOLS.RECOVER]({
        ...recoveryRequest,
        evidenceManifestSha256: 'f'.repeat(64),
        idempotencyKey: 'reject-wrong-r1-evidence', reason: 'must bind exact frozen evidence',
      })).resolves.toMatchObject({ status: 'error', reason: 'manifest_mismatch' });
      expect(JSON.stringify(registry.get(taskId))).toBe(beforeEvidenceMismatch);

      await expect(withoutBindingResolver[SUPERVISION_MCP_TOOLS.RECOVER](recoveryRequest))
        .resolves.toMatchObject({
          status: 'error', reason: 'identity_rejected',
          detail: expect.stringMatching(
            /^coordination identity target has no selected execution binding\. Use supervision_task_recover with recoveryMode=reset_revision/,
          ),
        });
      expect(registry.getAssignment(assignmentId)).toMatchObject({
        identity: { sessionName: worker.name },
        executionBinding: { actual: { sessionName: worker.name } },
        provisioning: { selectedPool: 'primary', origin: 'reused' },
      });

      await expect(brainHandlers[SUPERVISION_MCP_TOOLS.RECOVER](recoveryRequest))
        .resolves.toMatchObject({ status: 'ok', taskId, assignmentId, replay: false });

      const workerHandlers = createSupervisionMcpToolHandlers({
        userId: 'user-1', sessionName: worker.name, projectName: 'alpha', transport: 'stdio',
      } as McpRuntimeCaller, { registry: registryPort, resolveSessionIdentity: resolveIdentity });
      await expect(workerHandlers[SUPERVISION_MCP_TOOLS.INTENT]({
        taskId, assignmentId, intent: 'start',
      })).resolves.toMatchObject({ status: 'ok', fromStatus: 'delegated', toStatus: 'implementing' });

      expect(registry.getAssignment(assignmentId)).toMatchObject({
        identity: { sessionName: worker.name, agentType: 'codex-sdk', providerFamily: 'openai' },
        executionBinding: replacementBinding,
        provisioning: { selectedPool: 'primary', selectedConfig: replacementConfig, origin: 'reused' },
      });
      expect(registry.getAssignment(assignmentId)?.provisioning).not.toHaveProperty('createdSessionName');
      expect(registry.getAssignment(assignmentId)?.provisioning).not.toHaveProperty('provisionAttemptId');
      const recoveredGeneration = registry.getAssignment(assignmentId)?.generation;
      await expect(brainHandlers[SUPERVISION_MCP_TOOLS.RECOVER](recoveryRequest))
        .resolves.toMatchObject({ status: 'ok', taskId, assignmentId, replay: true });
      expect(registry.getAssignment(assignmentId)?.generation).toBe(recoveredGeneration);
      expect(registry.getAssignment(assignmentId)?.status).toBe('implementing');

      expect(registry.coordinateTaskAssignment({
        taskId,
        assignmentId,
        leaseAction: 'renew',
        identity: replacementIdentity,
        executionBinding: replacementBinding,
        provisioning: replacementProvisioning,
        expectedRevision: r1,
        expectedGeneration: recoveredGeneration,
        evidenceManifestSha256: frozen.bundle.manifestSha256,
        idempotencyKey: 'drift-authority-after-recorded-recovery',
        reason: 'simulate a later authoritative recovery before an old replay arrives',
      })).toMatchObject({ ok: true });
      const beforeDriftedReplay = authoritySnapshot();
      await expect(brainHandlers[SUPERVISION_MCP_TOOLS.RECOVER](recoveryRequest))
        .resolves.toMatchObject({ status: 'ok', taskId, assignmentId, replay: true });
      expect(authoritySnapshot()).toBe(beforeDriftedReplay);

      expect(registry.updateTask({ taskId, currentRevision: 'execution-authority-r2' }))
        .toMatchObject({ ok: false, reason: 'old_revision' });
      const beforeDelayedR1 = JSON.stringify(registry.get(taskId));
      await expect(brainHandlers[SUPERVISION_MCP_TOOLS.RECOVER](recoveryRequest))
        .resolves.toMatchObject({ status: 'ok', taskId, assignmentId, replay: true });
      expect(JSON.stringify(registry.get(taskId))).toBe(beforeDelayedR1);

      const dispatchMessage = vi.fn().mockResolvedValue('delivered');
      // Explicit contract change: the unique live Brain may deliberately move
      // the SAME assignment back to a previously superseded live target; the
      // daemon records that decision instead of preserving the old veto.
      await expect(dispatchSendMessage(caller, {
        target: oldWorker.name, message: 'authoritatively return to the former owner',
        task: { taskId, assignmentId, executionPool: 'primary' },
      }, {
        listSessions: () => [brain, oldWorker, worker], dispatchMessage,
        ensureSupervisionAssignmentWorktree: async () => ({
          ok: true, worktreePath: '/work/alpha/recovered/repo', baseRevision: 'a'.repeat(40), created: false,
        }),
      })).resolves.toMatchObject({ status: 'accepted', taskId, assignmentId });
      expect(dispatchMessage).toHaveBeenCalledOnce();
      dispatchMessage.mockClear();
      await expect(dispatchSendMessage(caller, {
        target: worker.name, message: 'resume SAME recovered assignment',
        task: { taskId, assignmentId, executionPool: 'primary' },
      }, {
        listSessions: () => [brain, worker], dispatchMessage,
        ensureSupervisionAssignmentWorktree: async () => ({
          ok: true, worktreePath: '/work/alpha/recovered/repo', baseRevision: 'a'.repeat(40), created: false,
        }),
      })).resolves.toMatchObject({ status: 'accepted', taskId, assignmentId });
      expect(dispatchMessage).toHaveBeenCalledOnce();
    } finally {
      resetSupervisionTaskRegistryForTests();
    }
  });

  it('lets the unique authoritative project Brain continue a same-project legacy task without a coordinator row', async () => {
    resetSupervisionTaskRegistryForTests();
    const registry = getSupervisionTaskRegistry();
    const taskId = 'legacy-no-coordinator-task';
    const assignmentId = 'legacy-no-coordinator-implementer';
    const target = session({
      name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'CC1',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6',
    } as never);
    const brain = session({
      name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Brain',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6',
      transportConfig: {
        supervision: {
          executionPools: {
            state: 'configured',
            primaryDevelopmentPool: {
              configs: [{
                agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6',
                capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
              }],
              controls: {},
            },
            economyTaskPool: { configs: [], controls: {} },
          },
          mode: 'supervised_audit', backend: 'codex-sdk', model: 'gpt-5.6', timeoutMs: 12_000,
          promptVersion: 'supervision_decision_v1', maxParseRetries: 1, maxAuditLoops: 2,
          taskRunPromptVersion: 'task_run_status_v1',
        },
      },
    } as never);
    const competingBrain = session({
      name: 'deck_alpha_brain_2', projectName: 'alpha', role: 'brain', label: 'Other Brain',
      agentType: 'codex-sdk', runtimeType: 'transport', activeModel: 'gpt-5.6',
    } as never);
    expect(registry.createOrGet({
      taskId, projectName: 'alpha', classification: 'independent_top_level', objective: 'legacy continuation',
    })).toMatchObject({ ok: true });
    expect(registry.createAssignment({
      assignmentId, taskId, role: 'implementer', identity: {
        sessionName: target.name, sessionInstanceId: target.sessionInstanceId!, runtimeEpoch: target.runtimeEpoch!,
        agentType: target.agentType, providerFamily: 'openai',
      },
      executionBinding: {
        pool: 'primary', origin: 'reused',
        requested: {
          capabilityId: 'supervision-exec-v1:transport:codex-sdk:openai:gpt-5.6',
          agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6',
        },
        actual: {
          sessionName: target.name, sessionInstanceId: target.sessionInstanceId!, runtimeEpoch: target.runtimeEpoch!,
          agentType: 'codex-sdk', providerFamily: 'openai', runtimeType: 'transport', model: 'gpt-5.6',
        },
      },
    })).toMatchObject({ ok: true });
    const dispatchMessage = vi.fn().mockResolvedValue('delivered');
    try {
      await expect(dispatchSendMessage(caller, {
        target: target.name,
        message: 'must fail closed while Brain authority is ambiguous',
        task: { taskId, assignmentId, executionPool: 'primary' },
      }, { listSessions: () => [brain, competingBrain, target], dispatchMessage }))
        .resolves.toMatchObject({ status: 'error', reason: 'identity_rejected' });
      expect(dispatchMessage).not.toHaveBeenCalled();
      const result = await dispatchSendMessage(caller, {
        target: target.name,
        message: 'resume the exact legacy assignment',
        task: { taskId, assignmentId, executionPool: 'primary' },
      }, {
        listSessions: () => [brain, target],
        dispatchMessage,
        ensureSupervisionAssignmentWorktree: async () => ({
          ok: true, worktreePath: '/work/alpha/.imcodes/asg', baseRevision: 'a'.repeat(40), created: false,
        }),
      });
      expect(result).toMatchObject({ status: 'accepted', taskId, assignmentId });
      expect(dispatchMessage).toHaveBeenCalledOnce();
    } finally {
      resetSupervisionTaskRegistryForTests();
    }
  });

  it('durably reports one Brain-resolvable blocker with readable and internal identities', async () => {
    resetSupervisionTaskRegistryForTests();
    const registry = getSupervisionTaskRegistry();
    const taskId = 'one-structured-blocker-task';
    const assignmentId = 'one-structured-blocker-assignment';
    const worker = session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'CC1' });
    const brain = session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Project Brain' });
    expect(registry.createOrGet({
      taskId, projectName: 'alpha', classification: 'independent_top_level', objective: 'escalate once',
    })).toMatchObject({ ok: true });
    expect(registry.createAssignment({
      assignmentId, taskId, role: 'implementer', identity: {
        sessionName: worker.name, sessionInstanceId: worker.sessionInstanceId!, runtimeEpoch: worker.runtimeEpoch!,
        agentType: worker.agentType, providerFamily: 'openai',
      },
    })).toMatchObject({ ok: true });
    expect(registry.updateTask({ taskId, status: 'implementing' })).toMatchObject({ ok: true });
    expect(registry.updateAssignment({
      assignmentId,
      identity: {
        sessionName: worker.name, sessionInstanceId: worker.sessionInstanceId!, runtimeEpoch: worker.runtimeEpoch!,
        agentType: worker.agentType, providerFamily: 'openai',
      },
      status: 'implementing',
    })).toMatchObject({ ok: true });
    const dispatchMessage = vi.fn().mockResolvedValue('delivered');
    const deps = {
      listSessions: () => [brain, worker], dispatchMessage,
      hasDeliveryEvidence: () => false,
    };
    try {
      const first = await reportImplementationNoProgressBlocker({ taskId, assignmentId }, deps);
      const second = await reportImplementationNoProgressBlocker({ taskId, assignmentId }, deps);
      expect(first).toMatchObject({ status: 'waiting', replay: false });
      expect(second).toMatchObject({ status: 'waiting', replay: true });
      expect(dispatchMessage).toHaveBeenCalledOnce();
      const report = JSON.parse(dispatchMessage.mock.calls[0]![1]);
      expect(report).toMatchObject({
        taskId, assignmentId, disposition: 'waiting_for_brain',
        exactError: 'implementation continuation budget exhausted without authoritative work activity or structured escalation',
        reporter: { label: 'CC1', sessionName: worker.name },
        brain: { label: 'Project Brain', sessionName: brain.name },
      });
      expect(report.options).toEqual(expect.arrayContaining(['repair_same_object_authority']));
      expect(report).not.toHaveProperty('missing');
      expect(JSON.parse(registry.getAssignment(assignmentId)!.blocker!)).toEqual(report);
    } finally {
      resetSupervisionTaskRegistryForTests();
    }
  });

  it('authorizes a no-progress escalation through durable dispatch and drain', async () => {
    resetSupervisionTaskRegistryForTests();
    clearAllResend();
    const registry = getSupervisionTaskRegistry();
    const taskId = 'durable-no-progress-task';
    const assignmentId = 'durable-no-progress-worker';
    const revision = 'durable-no-progress-r1';
    const worker = session({
      name: 'deck_durable_no_progress_worker', projectName: 'alpha', role: 'w1', label: 'Worker',
      agentType: 'codex-sdk', runtimeType: 'transport', providerId: 'codex-sdk',
    } as never);
    const brain = session({
      name: 'deck_durable_no_progress_brain', projectName: 'alpha', role: 'brain', label: 'Brain',
      agentType: 'codex-sdk', runtimeType: 'transport', providerId: 'codex-sdk',
    } as never);
    upsertSession(worker);
    upsertSession(brain);
    const liveWorker = getSession(worker.name)!;
    const liveBrain = getSession(brain.name)!;
    try {
      expect(registry.createOrGet({
        taskId, projectName: 'alpha', classification: 'independent_top_level',
        // Production can legitimately have no task.currentRevision yet; the
        // producer binds the row to assignment.auditRevision in that shape.
        objective: 'deliver no-progress escalation',
      })).toMatchObject({ ok: true });
      expect(registry.createAssignment({
        taskId, role: 'coordinator', required: false, identity: {
          sessionName: liveBrain.name,
          sessionInstanceId: liveBrain.sessionInstanceId!,
          runtimeEpoch: liveBrain.runtimeEpoch!,
          agentType: liveBrain.agentType,
          providerFamily: 'openai',
        },
      })).toMatchObject({ ok: true });
      expect(registry.createAssignment({
        assignmentId, taskId, role: 'implementer', identity: {
          sessionName: liveWorker.name,
          sessionInstanceId: liveWorker.sessionInstanceId!,
          runtimeEpoch: liveWorker.runtimeEpoch!,
          agentType: liveWorker.agentType,
          providerFamily: 'openai',
        }, auditRevision: revision,
      })).toMatchObject({ ok: true });
      expect(registry.updateTask({ taskId, status: 'implementing' })).toMatchObject({ ok: true });
      expect(registry.updateAssignment({
        assignmentId,
        identity: registry.getAssignment(assignmentId)!.identity,
        status: 'implementing',
      })).toMatchObject({ ok: true });

      const result = await reportImplementationNoProgressBlocker({ taskId, assignmentId }, {
        listSessions: () => [liveBrain, liveWorker],
        hasDeliveryEvidence: () => false,
        dispatchMessage: async (target, message, options) => {
          const queued = enqueueResend(target.name, {
            text: message,
            commandId: options.messageId,
            clientMessageId: options.messageId,
            deliveryMode: options.deliveryMode,
            supervisionReference: options.queueSupervisionReference,
            queuedAt: Date.now(),
          });
          if (!queued.accepted) throw new Error('queue rejected');
          return 'queued';
        },
      });
      expect(result).toMatchObject({ status: 'waiting', replay: false });
      expect(getResendCount(liveBrain.name)).toBe(1);
      const queuedMessageId = getResendEntries(liveBrain.name)[0]!.clientMessageId!;

      let deliveredReference: unknown;
      let deliveredCount = 0;
      const deliver = async (entry: Parameters<typeof enqueueResend>[1]) => {
        deliveredReference = entry.supervisionReference;
        const delivery = {
          targetSessionName: liveBrain.name,
          clientMessageId: entry.clientMessageId ?? entry.commandId ?? '',
          text: entry.text,
          supervisionReference: entry.supervisionReference,
        };
        const initialAdmission = resolveQueuedSupervisionHeartbeatDelivery(delivery);
        if (initialAdmission === 'retry') return RESEND_DISPATCH_CONTROL.RETRY;
        if (initialAdmission === 'stale') return RESEND_DISPATCH_CONTROL.STALE;
        // The deterministic id is part of the durable blocker authority, not
        // optional dedupe metadata. A replay under a different id is stale.
        expect(resolveQueuedSupervisionHeartbeatDelivery({
          ...delivery,
          clientMessageId: 'send_message_wrong_blocker_fingerprint',
        })).toBe('stale');
        const durableBlocker = registry.getAssignment(assignmentId)!.blocker!;
        expect(registry.updateAssignment({
          assignmentId,
          identity: registry.getAssignment(assignmentId)!.identity,
          blocker: 'waiting on CI logs; will retry',
        })).toMatchObject({ ok: true });
        expect(resolveQueuedSupervisionHeartbeatDelivery(delivery)).toBe('stale');
        expect(registry.updateAssignment({
          assignmentId,
          identity: registry.getAssignment(assignmentId)!.identity,
          blocker: durableBlocker,
        })).toMatchObject({ ok: true });
        expect(resolveQueuedSupervisionHeartbeatDelivery(delivery)).toBe('authorized');
        deliveredCount += 1;
        return 'sent' as const;
      };

      removeSession(liveBrain.name);
      await expect(drainResend(liveBrain.name, deliver)).resolves.toBe(0);
      expect(getResendCount(liveBrain.name)).toBe(1);
      expect(getTransportQueueStore().hasDeliveryTombstone(liveBrain.name, queuedMessageId))
        .toBe(false);

      upsertSession({ ...liveBrain, state: 'stopped', updatedAt: liveBrain.updatedAt + 1 });
      await expect(drainResend(liveBrain.name, deliver)).resolves.toBe(0);
      expect(getResendCount(liveBrain.name)).toBe(1);
      expect(getTransportQueueStore().hasDeliveryTombstone(liveBrain.name, queuedMessageId))
        .toBe(false);

      upsertSession({ ...liveBrain, state: 'idle', updatedAt: liveBrain.updatedAt + 2 });
      await expect(drainResend(liveBrain.name, deliver)).resolves.toBe(1);
      await expect(drainResend(liveBrain.name, deliver)).resolves.toBe(0);
      expect(deliveredCount).toBe(1);
      expect(deliveredReference).toMatchObject({
        kind: 'implementation_blocker', taskId, assignmentId, revision,
      });
      expect(getResendCount(liveBrain.name)).toBe(0);
    } finally {
      clearAllResend();
      removeSession(worker.name);
      removeSession(brain.name);
      resetSupervisionTaskRegistryForTests();
    }
  });

  it('refuses to fabricate an implementation no-progress blocker before a delegated assignment starts', async () => {
    resetSupervisionTaskRegistryForTests();
    const registry = getSupervisionTaskRegistry();
    const taskId = 'delegated-is-not-implementation-no-progress';
    const assignmentId = 'delegated-implementer';
    const worker = session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'CC1' });
    const brain = session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Project Brain' });
    expect(registry.createOrGet({
      taskId, projectName: 'alpha', classification: 'independent_top_level', objective: 'wait for initial delivery',
    })).toMatchObject({ ok: true });
    expect(registry.createAssignment({
      assignmentId, taskId, role: 'implementer', identity: {
        sessionName: worker.name, sessionInstanceId: worker.sessionInstanceId!, runtimeEpoch: worker.runtimeEpoch!,
        agentType: worker.agentType, providerFamily: 'openai',
      },
    })).toMatchObject({ ok: true });
    const dispatchMessage = vi.fn();
    try {
      await expect(reportImplementationNoProgressBlocker({ taskId, assignmentId }, {
        listSessions: () => [brain, worker], dispatchMessage,
      })).resolves.toEqual({ status: 'ignored', reason: 'implementation_not_started' });
      expect(registry.getAssignment(assignmentId)?.blocker).toBeUndefined();
      expect(dispatchMessage).not.toHaveBeenCalled();
    } finally {
      resetSupervisionTaskRegistryForTests();
    }
  });

  it('uses NEEDS_INPUT only when no unique same-project Brain can resolve the blocker', async () => {
    resetSupervisionTaskRegistryForTests();
    const registry = getSupervisionTaskRegistry();
    const taskId = 'external-input-blocker-task';
    const assignmentId = 'external-input-blocker-assignment';
    const worker = session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'CC1' });
    expect(registry.createOrGet({
      taskId, projectName: 'alpha', classification: 'independent_top_level', objective: 'need external input',
    })).toMatchObject({ ok: true });
    expect(registry.createAssignment({
      assignmentId, taskId, role: 'implementer', identity: {
        sessionName: worker.name, sessionInstanceId: worker.sessionInstanceId!, runtimeEpoch: worker.runtimeEpoch!,
        agentType: worker.agentType, providerFamily: 'openai',
      },
    })).toMatchObject({ ok: true });
    expect(registry.updateTask({ taskId, status: 'implementing' })).toMatchObject({ ok: true });
    expect(registry.updateAssignment({
      assignmentId,
      identity: {
        sessionName: worker.name, sessionInstanceId: worker.sessionInstanceId!, runtimeEpoch: worker.runtimeEpoch!,
        agentType: worker.agentType, providerFamily: 'openai',
      },
      status: 'implementing',
    })).toMatchObject({ ok: true });
    const dispatchMessage = vi.fn();
    try {
      const result = await reportImplementationNoProgressBlocker({ taskId, assignmentId }, {
        listSessions: () => [worker], dispatchMessage,
      });
      expect(result).toMatchObject({
        status: 'needs_input', replay: false,
        report: { disposition: 'needs_input', missing: expect.stringContaining('authoritative same-project Brain') },
      });
      expect(dispatchMessage).not.toHaveBeenCalled();
    } finally {
      resetSupervisionTaskRegistryForTests();
    }
  });

  it('carries the executor on a queued delivery too, not just an accepted one', async () => {
    // A message parked behind a busy turn is exactly when the caller most wants
    // to know who it is waiting on.
    const dispatchMessage = vi.fn().mockResolvedValue('queued');
    const result = await dispatchSendMessage(caller, {
      target: 'Coder',
      message: 'wait your turn',
      deliveryMode: 'queue',
    }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
      dispatchMessage,
    });

    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(result.deliveries[0]).toMatchObject({
      status: 'queued',
      execution: { sessionName: 'deck_alpha_w1', source: 'live' },
    });
  });

  it('honors explicit queue delivery without attempting active-turn append', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue('queued');
    const result = await dispatchSendMessage(caller, {
      target: 'Coder',
      message: 'wait your turn',
      deliveryMode: 'queue',
    }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
      dispatchMessage,
    });

    expect(result).toMatchObject({
      status: 'accepted',
      deliveries: [expect.objectContaining({ target: 'deck_alpha_w1', status: 'queued' })],
    });
    expect(dispatchMessage).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'deck_alpha_w1' }),
      `${buildAgentDelegationSenderLine('deck_alpha_brain')}\n\nwait your turn`,
      expect.objectContaining({ deliveryMode: 'queue' }),
    );
  });

  it('send_stop force-stops a resolved sibling via cancelSession', async () => {
    const cancelSession = vi.fn().mockResolvedValue(true);
    const result = await dispatchSendStop(caller, { target: 'Coder' }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
      cancelSession,
    });

    expect(result).toMatchObject({ status: 'accepted' });
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(isSendDispatchId(result.dispatchId)).toBe(true);
    expect(result.deliveries).toEqual([{ target: 'deck_alpha_w1', status: 'delivered' }]);
    expect(cancelSession).toHaveBeenCalledTimes(1);
    expect(cancelSession.mock.calls[0][0].name).toBe('deck_alpha_w1');
  });

  it('send_stop broadcast stops every sibling', async () => {
    const cancelSession = vi.fn().mockResolvedValue(true);
    const result = await dispatchSendStop(caller, { broadcast: true }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
        session({ name: 'deck_alpha_w2', projectName: 'alpha', role: 'w2', label: 'Coder2' }),
      ],
      cancelSession,
    });

    if (result.status !== 'accepted') throw new Error(JSON.stringify(result));
    expect(result).toMatchObject({ status: 'accepted' });
    expect(cancelSession).toHaveBeenCalledTimes(2);
    expect(result.deliveries.map((d) => d.target).sort()).toEqual(['deck_alpha_w1', 'deck_alpha_w2']);
  });

  it('send_stop errors when cancelSession is not configured', async () => {
    const result = await dispatchSendStop(caller, { target: 'Coder' }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
    });
    expect(result.status).toBe('error');
    if (result.status !== 'error') throw new Error('expected error');
    expect(result.reason).toBe('internal_error');
  });

  it('send_stop reports failure when the target cannot be stopped', async () => {
    const cancelSession = vi.fn().mockResolvedValue(false);
    const result = await dispatchSendStop(caller, { target: 'Coder' }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
      cancelSession,
    });
    expect(result.status).toBe('error');
  });

  it('treats sub-sessions as siblings of their parent project for target listing and dispatch', async () => {
    const sessions = [
      session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
      session({
        name: 'deck_sub_worker',
        projectName: 'deck_sub_worker',
        role: 'w1',
        label: 'Sub Worker',
        parentSession: 'deck_alpha_brain',
      }),
      session({ name: 'deck_alpha_w2', projectName: 'alpha', role: 'w2', label: 'Peer' }),
      session({ name: 'deck_beta_w1', projectName: 'beta', role: 'w1', projectDir: '/work/beta' }),
    ];
    const subCaller = {
      ...caller,
      sessionName: 'deck_sub_worker',
      projectName: 'deck_sub_worker',
    };
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);

    const targets = listSendTargets(subCaller, {}, { listSessions: () => sessions });
    const sent = await dispatchSendMessage(subCaller, { target: 'Peer', message: 'hello' }, {
      listSessions: () => sessions,
      dispatchMessage,
    });

    expect(targets.status).toBe('ok');
    if (targets.status !== 'ok') throw new Error('expected ok');
    expect(targets.items.map((item) => item.sessionName)).toEqual(['deck_alpha_brain', 'deck_alpha_w2']);
    expect(sent).toMatchObject({ status: 'accepted' });
    expect(dispatchMessage.mock.calls[0][0]).toMatchObject({ name: 'deck_alpha_w2' });
  });

  it('attributes MCP sends from team sub-sessions to the source member', async () => {
    const sessions = [
      session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Brain' }),
      session({
        name: 'deck_sub_cx1',
        projectName: 'deck_sub_cx1',
        role: 'w1',
        label: 'Cx1',
        parentSession: 'deck_alpha_brain',
        userCreated: true,
      }),
    ];
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);

    const result = await dispatchSendMessage({
      ...caller,
      userId: 'user-cx1',
      sessionName: 'deck_sub_cx1',
      projectName: 'deck_sub_cx1',
    }, { target: 'deck_alpha_brain', message: 'reply from cx1' }, {
      now: () => 12_345,
      listSessions: () => sessions,
      dispatchMessage,
    });

    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') throw new Error('expected accepted');
    expect(dispatchMessage.mock.calls[0][2]).toMatchObject({
      messageId: result.messageId,
      sharedActor: {
        actorUserId: 'user-cx1',
        actorDisplayName: 'Cx1',
        effectiveActorRole: 'server-member',
        origin: 'server-member',
        actionId: result.messageId,
        authorizedAt: 12_345,
        queuedAt: 12_345,
        snapshot: {
          target: { kind: 'main', serverId: 'local', sessionName: 'deck_alpha_brain' },
          effectiveRole: 'participant',
        },
      },
    });
  });

  it('rejects cross-project targets with identity_rejected and hints force=true, while allowing force=true only for exact live discoverable non-clone targets without metadata/broadcast/stop', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const cancelSession = vi.fn().mockResolvedValue(true);
    const foreignClone = session({
      name: 'deck_beta_clone1',
      projectName: 'beta',
      role: 'w2',
      projectDir: '/work/beta',
      executionCloneMetadata: { kind: 'execution_clone', createdBySessionName: 'deck_beta_brain' },
    });
    const foreignHidden = session({
      name: 'deck_beta_w3',
      projectName: 'beta',
      role: 'w3',
      projectDir: '/work/beta',
    });
    const foreignStopped = session({
      name: 'deck_beta_stopped',
      projectName: 'beta',
      role: 'w4',
      projectDir: '/work/beta',
      state: 'stopped',
    });
    const sessions = [
      session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
      session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'AlphaWorker' }),
      session({ name: 'deck_beta_w1', projectName: 'beta', role: 'w1', projectDir: '/work/beta', label: 'BetaBrain' }),
      foreignClone,
      foreignHidden,
      foreignStopped,
    ];

    // 1. Default cross-project send (normal + command) rejects with identity_rejected + force=true hint
    const denied = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: 'hello' }, {
      listSessions: () => sessions,
      dispatchMessage,
    });
    expect(denied).toMatchObject({ status: 'error', reason: 'identity_rejected' });
    expect(denied.status === 'error' ? denied.error : '').toContain('force=true');
    expect(denied.status === 'error' ? denied.error : '').toContain('sufficient reason');

    const deniedCmd = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: ' /compact ', command: true }, {
      listSessions: () => sessions,
      dispatchMessage,
    });
    expect(deniedCmd).toMatchObject({ status: 'error', reason: 'identity_rejected' });
    expect(deniedCmd.status === 'error' ? deniedCmd.error : '').toContain('force=true');
    expect(dispatchMessage).not.toHaveBeenCalled();

    // 2. listSendTargets still never discovers cross-project sessions
    const targetList = listSendTargets(caller, {}, { listSessions: () => sessions });
    expect(targetList.status).toBe('ok');
    if (targetList.status === 'ok') {
      expect(targetList.items.map((item) => item.sessionName)).toEqual(['deck_alpha_w1']);
    }

    // 3. Cross-project force=true delivers to exact live discoverable non-clone target immediately (no reason needed)
    const forced = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: 'sync alert', force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
    });
    expect(forced).toMatchObject({
      status: 'accepted',
      deliveries: [{ target: 'deck_beta_w1', status: 'delivered' }],
    });
    expect(dispatchMessage).toHaveBeenCalledTimes(1);
    expect(dispatchMessage.mock.calls[0]?.[2]).toMatchObject({ force: true });

    // 4. Cross-project command=true + force=true delivers message.trim() verbatim
    const forcedCmd = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: '\n  /status  \n', command: true, force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
    });
    expect(forcedCmd).toMatchObject({
      status: 'accepted',
      deliveries: [{ target: 'deck_beta_w1', status: 'delivered' }],
    });
    expect(dispatchMessage.mock.calls[1]?.[1]).toBe('/status');
    expect(dispatchMessage.mock.calls[1]?.[2]).toMatchObject({ command: true, force: true });

    // 5. Same-project force=true works normally
    const sameProjectForced = await dispatchSendMessage(caller, { target: 'deck_alpha_w1', message: 'same', force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
    });
    expect(sameProjectForced).toMatchObject({
      status: 'accepted',
      deliveries: [{ target: 'deck_alpha_w1', status: 'delivered' }],
    });

    // 6. Fuzzy label/agentType, stopped, clones, hidden internals, broadcast, /stop, and task/audit/clone/identity stay blocked
    const fuzzyDenied = await dispatchSendMessage(caller, { target: 'BetaBrain', message: 'hi', force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
    });
    expect(fuzzyDenied).toMatchObject({ status: 'error', reason: 'validation_failed' });

    const stoppedDenied = await dispatchSendMessage(caller, { target: 'deck_beta_stopped', message: 'hi', force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
    });
    expect(stoppedDenied).toMatchObject({ status: 'error', reason: 'validation_failed' });

    for (const restricted of ['deck_beta_clone1', 'deck_beta_w3']) {
      const res = await dispatchSendMessage(caller, { target: restricted, message: 'hi', force: true }, {
        listSessions: () => sessions,
        dispatchMessage,
      });
      expect(res, restricted).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    }

    const broadcastDenied = await dispatchSendMessage(caller, { broadcast: true, message: 'hi', force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
    });
    expect(broadcastDenied).toMatchObject({ status: 'error', reason: 'validation_failed' });

    const stopDenied = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: '/stop', force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
      cancelSession,
    });
    expect(stopDenied).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(cancelSession).not.toHaveBeenCalled();

    const stopCmdDenied = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: '/stop', command: true, force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
      cancelSession,
    });
    expect(stopCmdDenied).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(cancelSession).not.toHaveBeenCalled();

    for (const extra of [
      { task: { objective: 'cross-task' } },
      { reply: true, audit: { kind: 'supervision_audit' as const, attemptId: 'att_1', auditedSessionName: 'deck_beta_w1' } },
      { clone: { kind: 'execution_clone' as const, ephemeral: true as const, parentRunId: 'run_1', parentStage: 'generic_execution' as const } },
      { identity: { content: 'bad' } },
    ]) {
      const metaDenied = await dispatchSendMessage(caller, {
        target: 'deck_beta_w1',
        message: 'hi',
        force: true,
        ...extra,
      }, {
        listSessions: () => sessions,
        dispatchMessage,
      });
      expect(metaDenied).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    }
    expect(dispatchMessage).toHaveBeenCalledTimes(3);
  });

  it('prefers canonical exact session names over colliding local or foreign labels across default rejection, forced normal/command, same-project delivery, and metadata guards', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const localAliasCollision = session({
      name: 'deck_alpha_w1',
      projectName: 'alpha',
      role: 'w1',
      label: 'deck_beta_w1',
    });
    const localCanonical = session({
      name: 'deck_alpha_w2',
      projectName: 'alpha',
      role: 'w2',
      label: 'AlphaTwo',
    });
    const foreignCanonical = session({
      name: 'deck_beta_w1',
      projectName: 'beta',
      role: 'w1',
      projectDir: '/work/beta',
      label: 'deck_alpha_w2',
    });
    const sessions = [
      session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
      localAliasCollision,
      localCanonical,
      foreignCanonical,
    ];

    // Even with exactTargetOnly=false, targeting canonical foreign name deck_beta_w1 must NOT hit localAliasCollision!
    const denied = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: 'hello' }, {
      listSessions: () => sessions,
      dispatchMessage,
      exactTargetOnly: false,
    });
    expect(denied).toMatchObject({ status: 'error', reason: 'identity_rejected' });
    expect(denied.status === 'error' ? denied.error : '').toContain('force=true');
    expect(dispatchMessage).not.toHaveBeenCalled();

    // With force=true (normal + command), canonical foreign deck_beta_w1 receives it (NOT deck_alpha_w1)
    const forced = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: 'cross msg', force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
      exactTargetOnly: false,
    });
    expect(forced).toMatchObject({ status: 'accepted', deliveries: [{ target: 'deck_beta_w1' }] });
    expect(dispatchMessage.mock.calls[0]?.[0].name).toBe('deck_beta_w1');

    const forcedCmd = await dispatchSendMessage(caller, { target: 'deck_beta_w1', message: ' /compact ', command: true, force: true }, {
      listSessions: () => sessions,
      dispatchMessage,
      exactTargetOnly: false,
    });
    expect(forcedCmd).toMatchObject({ status: 'accepted', deliveries: [{ target: 'deck_beta_w1' }] });
    expect(dispatchMessage.mock.calls[1]?.[0].name).toBe('deck_beta_w1');
    expect(dispatchMessage.mock.calls[1]?.[1]).toBe('/compact');

    // Colliding local label must NOT prevent metadata guard from blocking cross-project task/clone/audit/identity
    for (const extra of [
      { task: { objective: 'bad cross task' } },
      { clone: { kind: 'execution_clone' as const, ephemeral: true as const, parentRunId: 'run_1', parentStage: 'generic_execution' as const } },
    ]) {
      const metaDenied = await dispatchSendMessage(caller, {
        target: 'deck_beta_w1',
        message: 'blocked',
        force: true,
        ...extra,
      }, {
        listSessions: () => sessions,
        dispatchMessage,
        exactTargetOnly: false,
      });
      expect(metaDenied).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    }

    // Reverse collision: targeting canonical same-project deck_alpha_w2 when foreign session has label='deck_alpha_w2'
    // still delivers to deck_alpha_w2 and is NOT misclassified as cross-project by metadata guards!
    const sameProj = await dispatchSendMessage(caller, {
      target: 'deck_alpha_w2',
      message: 'same project exact',
      force: true,
      identity: { content: 'bad' }, // proves it reached same-project identity validation instead of false cross-project block
    }, {
      listSessions: () => sessions,
      dispatchMessage,
      exactTargetOnly: false,
    });
    expect(sameProj).toMatchObject({ status: 'error', reason: 'validation_failed' });
    expect(sameProj.status === 'error' ? sameProj.error : '').not.toContain('cross-project');

    const sameProjDelivered = await dispatchSendMessage(caller, {
      target: 'deck_alpha_w2',
      message: 'same project ok',
      force: true,
    }, {
      listSessions: () => sessions,
      dispatchMessage,
      exactTargetOnly: false,
    });
    expect(sameProjDelivered).toMatchObject({ status: 'accepted', deliveries: [{ target: 'deck_alpha_w2' }] });
    expect(dispatchMessage.mock.calls[2]?.[0].name).toBe('deck_alpha_w2');

    // Stopped canonical session (cross-project or same-project) MUST NOT fall back to colliding local alias
    const stoppedForeign = session({
      name: 'deck_beta_stopped',
      projectName: 'beta',
      role: 'w2',
      projectDir: '/work/beta',
      state: 'stopped',
    });
    const stoppedSame = session({
      name: 'deck_alpha_stopped',
      projectName: 'alpha',
      role: 'w3',
      state: 'stopped',
    });
    const aliasForStoppedForeign = session({
      name: 'deck_alpha_alias1',
      projectName: 'alpha',
      role: 'w4',
      label: 'deck_beta_stopped',
    });
    const aliasForStoppedSame = session({
      name: 'deck_alpha_alias2',
      projectName: 'alpha',
      role: 'w5',
      label: 'deck_alpha_stopped',
    });
    const stoppedCollisionSessions = [
      ...sessions,
      stoppedForeign,
      stoppedSame,
      aliasForStoppedForeign,
      aliasForStoppedSame,
    ];
    for (const forceFlag of [false, true]) {
      for (const stoppedName of ['deck_beta_stopped', 'deck_alpha_stopped']) {
        const res = await dispatchSendMessage(caller, {
          target: stoppedName,
          message: 'must not hijack stopped target',
          ...(forceFlag ? { force: true } : {}),
        }, {
          listSessions: () => stoppedCollisionSessions,
          dispatchMessage,
          exactTargetOnly: false,
        });
        expect(res, `${stoppedName}:force=${forceFlag}`).toMatchObject({ status: 'error', reason: 'validation_failed' });
      }
    }
    expect(dispatchMessage).toHaveBeenCalledTimes(3);
  });

  it('rejects unscoped reply and broadcast without dispatching', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);

    const reply = await dispatchSendMessage({ ...caller, sessionName: null }, { target: 'deck_alpha_w1', message: 'hello', reply: true }, { dispatchMessage });
    const broadcast = await dispatchSendMessage({ ...caller, projectName: null }, { message: 'hello', broadcast: true }, { dispatchMessage });

    expect(reply).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(broadcast).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(dispatchMessage).not.toHaveBeenCalled();
  });

  it('sanitizes file path references and never reads file bytes', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const result = await dispatchSendMessage(caller, {
      target: 'deck_alpha_w1',
      message: 'review',
      files: ['src/a.ts', '/work/alpha/src/b.ts'],
    }, {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
      dispatchMessage,
    });

    expect(result.status).toBe('accepted');
    expect(dispatchMessage.mock.calls[0][1]).toContain('Referenced files:\n- src/a.ts\n- src/b.ts');
    expect(dispatchMessage.mock.calls[0][1]).not.toContain('file contents');
  });

  it('rejects outside-root file paths before dispatch', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const result = await dispatchSendMessage(caller, {
      target: 'deck_alpha_w1',
      message: 'review',
      files: ['../secret.txt'],
    }, {
      listSessions: () => [
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
      dispatchMessage,
    });

    expect(result).toMatchObject({ status: 'error', reason: 'scope_forbidden' });
    expect(dispatchMessage).not.toHaveBeenCalled();
  });

  it('returns original ids for 5 second idempotent replay and dispatches once', async () => {
    let now = 1000;
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const deps = {
      now: () => now,
      listSessions: () => [session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' })],
      dispatchMessage,
    };

    const first = await dispatchSendMessage(caller, { target: 'deck_alpha_w1', message: 'hello', idempotencyKey: 'same' }, deps);
    now += 4_999;
    const second = await dispatchSendMessage(caller, { target: 'deck_alpha_w1', message: 'hello again', idempotencyKey: 'same' }, deps);

    expect(first.status).toBe('accepted');
    expect(second.status).toBe('accepted');
    if (first.status !== 'accepted' || second.status !== 'accepted') throw new Error('expected accepted');
    expect(second.idempotentReplay).toBe(true);
    expect(second.dispatchId).toBe(first.dispatchId);
    expect(second.messageId).toBe(first.messageId);
    expect(dispatchMessage).toHaveBeenCalledTimes(1);
  });

  it('reports partial failures without caching idempotency replays', async () => {
    let now = 1000;
    const dispatchMessage = vi.fn(async (target: SessionRecord) => {
      if (target.name === 'deck_alpha_w2') throw new Error('Bearer secret-token failed');
    });
    const deps = {
      now: () => now,
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder1' }),
        session({ name: 'deck_alpha_w2', projectName: 'alpha', role: 'w2', label: 'Coder2' }),
      ],
      dispatchMessage,
    };

    const first = await dispatchSendMessage(caller, { message: 'hello', broadcast: true, idempotencyKey: 'partial' }, deps);
    now += 1_000;
    const second = await dispatchSendMessage(caller, { message: 'hello again', broadcast: true, idempotencyKey: 'partial' }, deps);

    expect(first).toMatchObject({
      status: 'accepted',
      partial: true,
      deliveries: [
        { target: 'deck_alpha_w1', status: 'delivered' },
        { target: 'deck_alpha_w2', status: 'failed', error: 'Bearer [redacted] failed' },
      ],
    });
    expect(second.status).toBe('accepted');
    if (second.status !== 'accepted') throw new Error('expected accepted');
    expect(second.idempotentReplay).toBeUndefined();
    expect(dispatchMessage).toHaveBeenCalledTimes(4);
  });

  it('rejects control-character file references and oversized send inputs', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const deps = {
      listSessions: () => [session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' })],
      dispatchMessage,
    };

    await expect(dispatchSendMessage(caller, {
      target: 'deck_alpha_w1',
      message: 'review',
      files: ['src/a.ts\n- injected'],
    }, deps)).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });

    await expect(dispatchSendMessage(caller, {
      target: 'deck_alpha_w1',
      message: 'x'.repeat(64 * 1024 + 1),
    }, deps)).resolves.toMatchObject({ status: 'error', reason: 'write_quota_exceeded' });

    await expect(dispatchSendMessage(caller, {
      target: 'deck_alpha_w1',
      message: 'review',
      files: Array.from({ length: 33 }, (_, index) => `src/${index}.ts`),
    }, deps)).resolves.toMatchObject({ status: 'error', reason: 'write_quota_exceeded' });

    expect(dispatchMessage).not.toHaveBeenCalled();
  });

  it('can require exact session targets for MCP without removing hook label compatibility', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const deps = {
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' }),
      ],
      dispatchMessage,
    };

    await expect(dispatchSendMessage(caller, { target: 'Coder', message: 'hello' }, {
      ...deps,
      exactTargetOnly: true,
    })).resolves.toMatchObject({ status: 'error', reason: 'validation_failed' });
    await expect(dispatchSendMessage(caller, { target: 'deck_alpha_w1', message: 'hello' }, {
      ...deps,
      exactTargetOnly: true,
    })).resolves.toMatchObject({ status: 'accepted' });
  });

  it('surfaces cron structured send partial deliveries', async () => {
    const dispatchMessage = vi.fn(async (target: SessionRecord) => {
      if (target.name === 'deck_alpha_w2') throw new Error('transport failed');
    });

    const result = await dispatchCronSend({
      fromSessionName: 'deck_alpha_brain',
      message: 'hello',
      target: '',
      broadcast: true,
    }, {
      getSession: (name) => session({ name, projectName: 'alpha', role: 'brain' }),
      listSessions: () => [
        session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' }),
        session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder1' }),
        session({ name: 'deck_alpha_w2', projectName: 'alpha', role: 'w2', label: 'Coder2' }),
      ],
      dispatchMessage,
    });

    expect(result.status).toBe('partial');
    expect(result.deliveries).toEqual([
      expect.objectContaining({ target: 'deck_alpha_w1', status: 'delivered' }),
      expect.objectContaining({ target: 'deck_alpha_w2', status: 'failed', error: 'transport failed' }),
    ]);
  });

  it('attributes hook sends involving team sub-sessions to the source member', async () => {
    const brain = session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Brain' });
    const sub = session({
      name: 'deck_sub_cc1',
      projectName: 'deck_sub_cc1',
      role: 'w1',
      label: 'CC1',
      parentSession: 'deck_alpha_brain',
      userCreated: true,
    });
    const dispatchMessage = vi.fn().mockResolvedValue('queued');

    const result = await dispatchHookSend({
      from: 'deck_sub_cc1',
      targetRecords: [brain],
      message: 'hook reply',
    }, {
      now: () => 22_222,
      getSession: (name) => (name === sub.name ? sub : name === brain.name ? brain : undefined),
      dispatchMessage,
    });

    expect(result.queued).toEqual(['deck_alpha_brain']);
    expect(result.messages).toEqual([
      expect.objectContaining({ target: 'deck_alpha_brain', status: 'queued' }),
    ]);
    expect(dispatchMessage.mock.calls[0][2]).toMatchObject({
      deliveryMode: 'append',
      sharedActor: {
        actorDisplayName: 'CC1',
        effectiveActorRole: 'server-member',
        origin: 'server-member',
        snapshot: {
          target: { kind: 'main', serverId: 'local', sessionName: 'deck_alpha_brain' },
        },
      },
    });
  });

  it('adds callback instructions when reply is requested', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const origin = session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Brain' });
    const target = session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Coder' });
    await dispatchSendMessage(caller, { target: 'deck_alpha_w1', message: 'do it', reply: true }, {
      listSessions: () => [origin, target],
      dispatchMessage,
    });

    expect(dispatchMessage.mock.calls[0][1]).toContain('<imcodes-agent-delegation-reply-instruction-v2>');
    expect(dispatchMessage.mock.calls[0][1]).toContain('delegation_reply');
    expect(dispatchMessage.mock.calls[0][1]).not.toContain('send your response using: imcodes send');
  });

  it('persists strict supervision audit purpose only for one reply-enabled target', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue(undefined);
    const origin = session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' });
    // A real third session is the audit SUBJECT. The dispatching Brain is
    // neither auditor nor audited, so it must not stand in as either.
    const audited = session({
      name: 'deck_alpha_impl', projectName: 'alpha', role: 'w2',
      parentSession: 'deck_alpha_brain', label: 'Impl',
    });
    const target = session({
      name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1',
      parentSession: 'deck_alpha_brain', label: 'Auditor',
    });
    const result = await dispatchSendMessage(caller, {
      target: target.name,
      message: 'perform the configured audit',
      reply: true,
      audit: {
        kind: AGENT_DELEGATION_PURPOSES.SUPERVISION_AUDIT,
        attemptId: 'automatic_audit_attempt_1',
        auditedSessionName: 'deck_alpha_impl',
      },
    }, {
      listSessions: () => [origin, audited, target],
      dispatchMessage,
    });

    if (result.status !== 'accepted') throw new Error(JSON.stringify(result));
    expect(result).toMatchObject({ status: 'accepted' });
    const delegationId = result.deliveries[0]?.delegationId;
    expect(delegationId).toBeTruthy();
    expect(getDelegationReplyStore().get(delegationId!)).toMatchObject({
      purpose: AGENT_DELEGATION_PURPOSES.SUPERVISION_AUDIT,
      auditAttemptId: 'automatic_audit_attempt_1',
    });
    expect(dispatchMessage.mock.calls[0][1]).toContain('peer_audit_reply');
    expect(dispatchMessage.mock.calls[0][1]).toContain('"attemptId":"automatic_audit_attempt_1"');
    expect(dispatchMessage.mock.calls[0][1]).not.toContain('Use the delegation_reply tool');

    await expect(dispatchSendMessage(caller, {
      target: target.name,
      message: 'invalid uncorrelated audit',
      audit: {
        kind: AGENT_DELEGATION_PURPOSES.SUPERVISION_AUDIT,
        attemptId: 'automatic_audit_attempt_2',
        auditedSessionName: 'deck_alpha_impl',
      },
    }, {
      listSessions: () => [origin, audited, target],
      dispatchMessage,
    })).resolves.toMatchObject({
      status: 'error',
      reason: 'validation_failed',
    });
  });
});

describe('send-tool auto-provision identity limit', () => {
  const brain = session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain' });

  it('rejects an auto-provision identity one code point over the session limit before dispatch', async () => {
    const dispatchMessage = vi.fn();
    await expect(dispatchSendMessage(caller, {
      message: 'spawn a worker', idempotencyKey: 'identity-over-limit',
      task: { autoProvision: true },
      identity: { content: '😀'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS + 1) },
    } as never, { listSessions: () => [brain], dispatchMessage })).resolves.toMatchObject({
      status: 'error', error: 'identity_content_too_large',
    });
    expect(dispatchMessage).not.toHaveBeenCalled();
  });

  it('lets an identity at exactly the session limit through the identity gate', async () => {
    const result = await dispatchSendMessage(caller, {
      message: 'spawn a worker', idempotencyKey: 'identity-at-limit',
      task: { autoProvision: true },
      identity: { content: '😀'.repeat(SESSION_IDENTITY_SESSION_MAX_CHARS) },
    } as never, { listSessions: () => [brain], dispatchMessage: vi.fn() }) as { error?: string };
    expect(result.error).not.toBe('identity_content_too_large');
  });
});

describe('send-tool emergency mode', () => {
  const brain = session({ name: 'deck_alpha_brain', projectName: 'alpha', role: 'brain', label: 'Brain' });
  const worker = session({ name: 'deck_alpha_w1', projectName: 'alpha', role: 'w1', label: 'Worker' });

  it('passes emergency: true and cancelSession to dispatchMessage', async () => {
    const dispatchMessage = vi.fn().mockResolvedValue('sent');
    const cancelSession = vi.fn().mockResolvedValue(true);

    const result = await dispatchSendMessage(caller, {
      target: worker.name,
      message: 'emergency interrupt and steer',
      emergency: true,
    }, {
      listSessions: () => [brain, worker],
      dispatchMessage,
      cancelSession,
    });

    expect(result.status).toBe('accepted');
    expect(dispatchMessage).toHaveBeenCalledWith(
      expect.objectContaining({ name: worker.name }),
      expect.stringContaining('emergency interrupt and steer'),
      expect.objectContaining({
        emergency: true,
        cancelSession,
      }),
    );
  });

  it('rejects emergency send when deliveryMode is queue', async () => {
    const dispatchMessage = vi.fn();

    const result = await dispatchSendMessage(caller, {
      target: worker.name,
      message: 'emergency cannot queue',
      emergency: true,
      deliveryMode: 'queue',
    }, {
      listSessions: () => [brain, worker],
      dispatchMessage,
    });

    expect(result).toMatchObject({
      status: 'error',
      reason: 'validation_failed',
      error: 'emergency send cannot use deliveryMode=queue',
    });
    expect(dispatchMessage).not.toHaveBeenCalled();
  });
});

