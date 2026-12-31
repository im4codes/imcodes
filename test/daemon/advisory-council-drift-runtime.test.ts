import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import {
  ADVISORY_COUNCIL_L1_SOURCE,
  ADVISORY_DRIFT_SILENT_OK,
  type AdvisoryDriftWatchdogState,
} from '../../shared/advisory-council-drift.js';
import { SESSION_CONTROL_METADATA_COMMAND_FIELD } from '../../shared/session-control-commands.js';
import { TASK_PAIR_NO_AUDITOR, type TaskPairMarker, type TaskPairState } from '../../shared/task-pair.js';
import type { ProviderError, ProviderStatusUpdate, ToolCallEvent, TransportProvider } from '../../src/agent/transport-provider.js';
import { PROVIDER_ERROR_CODES } from '../../src/agent/transport-provider.js';
import {
  TransportSessionRuntime,
  setAdvisoryCouncilDriftRuntimeHooks,
} from '../../src/agent/transport-session-runtime.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import {
  AdvisoryCouncilDriftWatchdog,
  defaultAdvisoryCouncilDriftWatchdog,
  type DriftWatchdogStateStore,
} from '../../src/daemon/advisory-council-drift-watchdog.js';
import type { SessionRecord } from '../../src/store/session-store.js';
import { TaskPairService } from '../../src/daemon/task-pairs/service.js';
import { setTaskPairDeliveryDepsForTests } from '../../src/daemon/task-pairs/delivery.js';
import { TaskPairStore, getTaskPairStore, setTaskPairStoreForTests } from '../../src/daemon/task-pairs/store.js';
import { putTaskPairFixture } from '../helpers/task-pair-fixture.js';

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: vi.fn(), on: () => () => {} },
}));

function makeFakeProvider() {
  let onCompleteCb: ((sid: string, msg: AgentMessage) => void) | null = null;
  let onErrorCb: ((sid: string, err: ProviderError) => void) | null = null;
  let onToolCallCb: ((sid: string, tool: ToolCallEvent) => void) | null = null;
  let onDeltaCb: ((sid: string, delta: MessageDelta) => void) | null = null;
  let onStatusCb: ((sid: string, status: ProviderStatusUpdate) => void) | null = null;

  const provider: TransportProvider = {
    id: 'fake-drift-provider',
    connectionMode: 'persistent',
    sessionOwnership: 'provider',
    capabilities: {
      streaming: true,
      toolCalling: true,
      approval: false,
      sessionRestore: false,
      multiTurn: true,
      attachments: false,
      contextSupport: 'full-normalized-context-injection',
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    send: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    createSession: vi.fn(async () => 'prov-sid-1'),
    endSession: vi.fn(async () => {}),
    onDelta: (cb) => { onDeltaCb = cb; return () => { onDeltaCb = null; }; },
    onComplete: (cb) => { onCompleteCb = cb; return () => { onCompleteCb = null; }; },
    onError: (cb) => { onErrorCb = cb; return () => { onErrorCb = null; }; },
    onToolCall: (cb) => { onToolCallCb = cb; return () => { onToolCallCb = null; }; },
    onStatus: (cb) => { onStatusCb = cb; return () => { onStatusCb = null; }; },
  };

  return {
    provider,
    emitComplete: (msg: AgentMessage) => onCompleteCb?.('prov-sid-1', msg),
    emitError: (err: ProviderError) => onErrorCb?.('prov-sid-1', err),
    emitToolCall: (tool: ToolCallEvent) => onToolCallCb?.('prov-sid-1', tool),
    emitDelta: (delta: MessageDelta) => onDeltaCb?.('prov-sid-1', delta),
    emitStatus: (status: ProviderStatusUpdate) => onStatusCb?.('prov-sid-1', status),
  };
}

function makeRuntime(provider: TransportProvider) {
  return new TransportSessionRuntime(provider, 'deck_app_brain');
}

describe('advisory council drift runtime & milestone hooks', () => {
  beforeEach(() => {
    resetTransportQueueStoreForTests();
    setAdvisoryCouncilDriftRuntimeHooks(null);
    setTaskPairStoreForTests(new TaskPairStore(':memory:'));
    setTaskPairDeliveryDepsForTests({ send: vi.fn(async () => {}) });
  });

  afterEach(() => {
    setAdvisoryCouncilDriftRuntimeHooks(null);
    setTaskPairDeliveryDepsForTests(undefined);
    vi.restoreAllMocks();
  });

  it('propagates council_l1 originSource through completion, compaction, and failure, while leaving subsequent normal turns untagged', async () => {
    const fake = makeFakeProvider();
    const runtime = makeRuntime(fake.provider);
    await runtime.initialize({
      sessionName: 'deck_app_brain',
      cwd: '/tmp',
      agentType: 'claude-code-sdk',
    });

    const substantiveCalls: Array<{ sessionKey: string; opts?: { source?: string } }> = [];
    const compactionCalls: Array<{ sessionKey: string; opts?: { source?: string } }> = [];
    const failureCalls: Array<{ sessionKey: string; opts?: { source?: string; failureKey?: string } }> = [];
    setAdvisoryCouncilDriftRuntimeHooks({
      onSubstantiveTurn: (sessionKey, opts) => { substantiveCalls.push({ sessionKey, opts }); },
      onCompaction: (sessionKey, opts) => { compactionCalls.push({ sessionKey, opts }); },
      onTurnFailure: (sessionKey, opts) => { failureCalls.push({ sessionKey, opts }); },
    });

    // 1. Pure council_l1 turn completing with compaction.
    runtime.send('Drift alert reaction', 'msg_l1_1', undefined, undefined, {
      originSource: ADVISORY_COUNCIL_L1_SOURCE,
    });
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(1));
    fake.emitComplete({
      id: 'reply_1',
      role: 'assistant',
      content: 'Noted.',
      ts: Date.now(),
      metadata: { [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact' },
    } as AgentMessage);
    expect(substantiveCalls[0]?.opts?.source).toBe(ADVISORY_COUNCIL_L1_SOURCE);
    expect(compactionCalls[0]?.opts?.source).toBe(ADVISORY_COUNCIL_L1_SOURCE);

    // 2. Pure council_l1 turn failing asynchronously.
    runtime.send('Drift alert reaction 2', 'msg_l1_2', undefined, undefined, {
      originSource: ADVISORY_COUNCIL_L1_SOURCE,
    });
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(2));
    fake.emitError({ code: 'PROVIDER_ERROR', message: 'boom', recoverable: true });
    expect(failureCalls).toHaveLength(1);
    expect(failureCalls[0]?.opts?.source).toBe(ADVISORY_COUNCIL_L1_SOURCE);

    // 3. Normal human turn right after must NOT carry council_l1 source.
    runtime.send('Normal task', 'msg_user_1');
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(3));
    fake.emitComplete({
      id: 'reply_2',
      role: 'assistant',
      content: 'Done.',
      ts: Date.now(),
    } as AgentMessage);
    expect(substantiveCalls[1]?.opts?.source).toBeUndefined();
  });

  it('tracks async provider errors and tool errors with distinct failureKeys while excluding user CANCELLED', async () => {
    const fake = makeFakeProvider();
    const runtime = makeRuntime(fake.provider);
    await runtime.initialize({
      sessionName: 'deck_app_brain',
      cwd: '/tmp',
      agentType: 'claude-code-sdk',
    });

    const failures: Array<{ source?: string; failureKey?: string }> = [];
    setAdvisoryCouncilDriftRuntimeHooks({
      onTurnFailure: (_sessionKey, opts) => { failures.push(opts ?? {}); },
    });

    // Three consecutive async provider errors without any completed text.
    for (let i = 1; i <= 3; i += 1) {
      runtime.send(`Prompt ${i}`, `msg_err_${i}`);
      await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(i));
      fake.emitError({ code: 'INTERNAL_ERROR', message: `fail ${i}`, recoverable: true });
    }
    expect(failures).toHaveLength(3);
    expect(new Set(failures.map((f) => f.failureKey)).size).toBe(3);

    // User cancellation MUST NOT count as a failure.
    runtime.send('Cancel me', 'msg_cancel');
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(4));
    fake.emitError({ code: PROVIDER_ERROR_CODES.CANCELLED, message: 'cancelled', recoverable: false });
    expect(failures).toHaveLength(3);

    // Tool failure emits a failure with tool-error key.
    runtime.send('Run tool', 'msg_tool');
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(5));
    fake.emitToolCall({ id: 'tc_1', name: 'bash', status: 'running' });
    fake.emitToolCall({ id: 'tc_1', name: 'bash', status: 'error' });
    expect(failures).toHaveLength(4);
    expect(failures[3]?.failureKey).toMatch(/^tool-error:[a-f0-9-]+:tc_1$/);
  });

  it('triggers onMilestone for no-auditor DONE and dedupes audited PASS followed by DONE per round', async () => {
    const milestoneSpy = vi.spyOn(defaultAdvisoryCouncilDriftWatchdog, 'onMilestone')
      .mockResolvedValue({ triggered: false, reason: 'disabled' });
    const service = new TaskPairService();
    const project = 'driftproj';
    const brain = 'deck_driftproj_brain';
    const exec = 'deck_sub_driftexec';
    const aud = 'deck_sub_driftaud';
    const store = getTaskPairStore();

    // Case 1: no-auditor pair reaching DONE (awaiting_brain_decision).
    putTaskPairFixture(store, project, {
      taskId: 'tsk_noaud',
      brain,
      executor: exec,
      auditor: TASK_PAIR_NO_AUDITOR,
      status: 'working',
      flags: [],
      flagSides: {},
      round: 0,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 0,
      createdAt: 1000,
      updatedAt: 1000,
    } as TaskPairState);

    service.applyMarker({
      project,
      writer: exec,
      source: 'marker',
      eventId: 'ev_noaud_1',
      marker: { verb: 'DONE', knownVerb: 'DONE', taskId: 'tsk_noaud', attrs: {}, lineIndex: 0, markerIndex: 0 } as TaskPairMarker,
    });
    await vi.waitFor(() => expect(milestoneSpy).toHaveBeenCalledTimes(1));
    expect(milestoneSpy).toHaveBeenCalledWith(brain, { eventKey: 'task-pair:tsk_noaud:round:0' });

    // Case 2: audited pair PASS followed by DONE fires only ONCE for round 0 without clobbering pass-done-notice.
    putTaskPairFixture(store, project, {
      taskId: 'tsk_aud',
      brain,
      executor: exec,
      auditor: aud,
      status: 'in_audit',
      flags: [],
      flagSides: {},
      round: 1,
      blocking: ['P0'],
      previousAuditors: [],
      capCounts: {},
      capRound: 0,
      createdAt: 1000,
      updatedAt: 1000,
      material: { path: '/tmp/tsk_aud', at: 1000 },
      workspace: { kind: 'dir', path: '/tmp/tsk_aud', createdAt: 1000, status: 'active' },
    } as TaskPairState);

    const passRes = service.applyMarker({
      project,
      writer: aud,
      source: 'marker',
      eventId: 'ev_aud_pass',
      marker: {
        verb: 'PASS',
        knownVerb: 'PASS',
        taskId: 'tsk_aud',
        attrs: { blocking: 'P0', p0: '0' },
        lineIndex: 0,
        markerIndex: 0,
      } as TaskPairMarker,
    });
    expect(passRes.toStatus).toBe('passed');
    await vi.waitFor(() => expect(milestoneSpy).toHaveBeenCalledTimes(2));
    expect(milestoneSpy).toHaveBeenLastCalledWith(brain, { eventKey: 'task-pair:tsk_aud:round:1' });

    const doneRes = service.applyMarker({
      project,
      writer: exec,
      source: 'marker',
      eventId: 'ev_aud_done',
      marker: { verb: 'DONE', knownVerb: 'DONE', taskId: 'tsk_aud', attrs: {}, lineIndex: 0, markerIndex: 0 } as TaskPairMarker,
    });
    expect(doneRes.toStatus).toBe('done');
    await new Promise((r) => setTimeout(r, 20));
    expect(milestoneSpy).toHaveBeenCalledTimes(2);
    const liveness = store.getPair(project, 'tsk_aud')!.liveness;
    expect(liveness.notified).toContain('pass-done-notice:1');
    expect(liveness.notified).toContain('drift-milestone:1');
  });

  it('namespaces runtime failure keys across restarts so new failures advance the persisted cursor', async () => {
    const brain: SessionRecord = {
      name: 'deck_app_brain',
      projectName: 'app',
      role: 'brain',
      agentType: 'claude-code-sdk',
      state: 'idle',
      projectDir: '/tmp',
      createdAt: 1000,
      updatedAt: 1000,
      transportConfig: {
        advisoryCouncil: {
          templateId: 'lightweight_1',
          slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv1' }],
          driftWatchdogMode: 'on',
          updatedAt: 1000,
        },
      },
    } as SessionRecord;
    const advisor: SessionRecord = {
      name: 'deck_sub_adv1',
      projectName: 'app',
      role: 'w1',
      parentSession: 'deck_app_brain',
      agentType: 'codex-sdk',
      state: 'idle',
      projectDir: '/tmp',
      createdAt: 1000,
      updatedAt: 1000,
      transportConfig: {
        pinned: true,
        advisor: { slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', parentBrainSession: 'deck_app_brain' },
      },
    } as SessionRecord;

    const map = new Map<string, AdvisoryDriftWatchdogState>();
    const stateStore: DriftWatchdogStateStore = {
      get: (k) => (map.has(k) ? { ...map.get(k)! } : null),
      set: (k, v) => { map.set(k, { ...v }); },
    };
    let now = 50_000_000;
    const dispatchToAdvisor = vi.fn(async () => ADVISORY_DRIFT_SILENT_OK);
    const watchdog = new AdvisoryCouncilDriftWatchdog({
      getSession: (n) => (n === brain.name ? brain : undefined),
      listSessions: () => [brain, advisor],
      stateStore,
      readDigestContext: async () => ({ summary: '', activeRules: '', recentTurns: [] }),
      dispatchToAdvisor,
      emitTimeline: vi.fn(),
      broadcastAlert: vi.fn(),
      now: () => now,
    });

    const pending: Promise<unknown>[] = [];
    setAdvisoryCouncilDriftRuntimeHooks({
      onTurnFailure: (k, opts) => { pending.push(watchdog.onTurnFailure(k, opts)); },
      onToolSuccess: (k, opts) => { watchdog.resetConsecutiveFailures(k, opts); },
    });

    // Runtime #1: 3 failures (dispatch:<inst1>:1..3) trigger check #1.
    const fake1 = makeFakeProvider();
    const rt1 = makeRuntime(fake1.provider);
    await rt1.initialize({ sessionName: 'deck_app_brain', cwd: '/tmp', agentType: 'claude-code-sdk' });
    for (let i = 1; i <= 3; i += 1) {
      rt1.send(`p${i}`, `m1_${i}`);
      await vi.waitFor(() => expect(fake1.provider.send).toHaveBeenCalledTimes(i));
      fake1.emitError({ code: 'INTERNAL_ERROR', message: 'fail', recoverable: true });
    }
    await Promise.all(pending);
    expect(dispatchToAdvisor).toHaveBeenCalledTimes(1);

    // Advance past cooldown and rebuild runtime #2 (_nextDispatchId resets to 0) on the SAME stateStore.
    now += 40 * 60 * 1000;
    pending.length = 0;
    const fake2 = makeFakeProvider();
    const rt2 = makeRuntime(fake2.provider);
    await rt2.initialize({ sessionName: 'deck_app_brain', cwd: '/tmp', agentType: 'claude-code-sdk' });
    for (let i = 1; i <= 3; i += 1) {
      rt2.send(`q${i}`, `m2_${i}`);
      await vi.waitFor(() => expect(fake2.provider.send).toHaveBeenCalledTimes(i));
      fake2.emitError({ code: 'INTERNAL_ERROR', message: 'fail', recoverable: true });
    }
    await Promise.all(pending);
    expect(dispatchToAdvisor).toHaveBeenCalledTimes(2);
  });

  it('resets consecutive failure count on valid tool success without incrementing turns, while 3 consecutive tool errors trigger', async () => {
    const brain: SessionRecord = {
      name: 'deck_app_brain',
      projectName: 'app',
      role: 'brain',
      agentType: 'claude-code-sdk',
      state: 'idle',
      projectDir: '/tmp',
      createdAt: 1000,
      updatedAt: 1000,
      transportConfig: {
        advisoryCouncil: {
          templateId: 'lightweight_1',
          slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: 'deck_sub_adv1' }],
          driftWatchdogMode: 'on',
          updatedAt: 1000,
        },
      },
    } as SessionRecord;
    const advisor: SessionRecord = {
      name: 'deck_sub_adv1',
      projectName: 'app',
      role: 'w1',
      parentSession: 'deck_app_brain',
      agentType: 'codex-sdk',
      state: 'idle',
      projectDir: '/tmp',
      createdAt: 1000,
      updatedAt: 1000,
      transportConfig: {
        pinned: true,
        advisor: { slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', parentBrainSession: 'deck_app_brain' },
      },
    } as SessionRecord;

    const map = new Map<string, AdvisoryDriftWatchdogState>();
    const stateStore: DriftWatchdogStateStore = {
      get: (k) => (map.has(k) ? { ...map.get(k)! } : null),
      set: (k, v) => { map.set(k, { ...v }); },
    };
    const dispatchToAdvisor = vi.fn(async () => ADVISORY_DRIFT_SILENT_OK);
    const watchdog = new AdvisoryCouncilDriftWatchdog({
      getSession: (n) => (n === brain.name ? brain : undefined),
      listSessions: () => [brain, advisor],
      stateStore,
      readDigestContext: async () => ({ summary: '', activeRules: '', recentTurns: [] }),
      dispatchToAdvisor,
      emitTimeline: vi.fn(),
      broadcastAlert: vi.fn(),
      now: () => 80_000_000,
    });

    const pending: Promise<unknown>[] = [];
    setAdvisoryCouncilDriftRuntimeHooks({
      onTurnFailure: (k, opts) => { pending.push(watchdog.onTurnFailure(k, opts)); },
      onToolSuccess: (k, opts) => { watchdog.resetConsecutiveFailures(k, opts); },
    });

    const fake = makeFakeProvider();
    const rt = makeRuntime(fake.provider);
    await rt.initialize({ sessionName: 'deck_app_brain', cwd: '/tmp', agentType: 'claude-code-sdk' });
    rt.send('Work with tools', 'm_tools');
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(1));

    // Interleaved error -> complete -> error -> complete -> error must NOT trigger.
    fake.emitToolCall({ id: 't1', name: 'Bash', status: 'error' });
    fake.emitToolCall({ id: 't2', name: 'Bash', status: 'complete' });
    fake.emitToolCall({ id: 't3', name: 'Bash', status: 'error' });
    fake.emitToolCall({ id: 't4', name: 'Bash', status: 'complete' });
    fake.emitToolCall({ id: 't5', name: 'Bash', status: 'error' });
    await Promise.all(pending);
    expect(dispatchToAdvisor).not.toHaveBeenCalled();
    expect(watchdog.getStateSnapshot('deck_app_brain').consecutiveRetryCount).toBe(1);
    expect(watchdog.getStateSnapshot('deck_app_brain').nonL1TurnsSinceLastAudit).toBe(0);

    // Two more consecutive errors (total 3) DO trigger.
    fake.emitToolCall({ id: 't6', name: 'Bash', status: 'error' });
    fake.emitToolCall({ id: 't7', name: 'Bash', status: 'error' });
    await Promise.all(pending);
    expect(dispatchToAdvisor).toHaveBeenCalledTimes(1);
  });

  it('preserves council_l1 originSource across pre-dispatch checkSessionCompaction and committed status compaction paths', async () => {
    const fake = makeFakeProvider();
    fake.provider.checkSessionCompaction = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const rt = makeRuntime(fake.provider);
    await rt.initialize({ sessionName: 'deck_app_brain', cwd: '/tmp', agentType: 'claude-code-sdk' });

    const compactions: Array<{ source?: string }> = [];
    setAdvisoryCouncilDriftRuntimeHooks({
      onCompaction: (_k, opts) => { compactions.push(opts ?? {}); },
    });

    // 1. Pre-dispatch checkSessionCompaction returning true during pure council_l1 turn.
    rt.send('L1 alert reaction', 'm_l1_compact_1', undefined, undefined, {
      originSource: ADVISORY_COUNCIL_L1_SOURCE,
    });
    await vi.waitFor(() => expect(compactions.length).toBeGreaterThanOrEqual(1));
    expect(compactions[0]?.source).toBe(ADVISORY_COUNCIL_L1_SOURCE);

    // 2. Committed compaction observed via onStatus during pure council_l1 turn, settled via onComplete.
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(1));
    fake.emitStatus({ status: 'compacting', compactionOutcome: 'committed', compactionSessionVerified: true });
    fake.emitComplete({ id: 'r_compact_1', role: 'assistant', content: 'ok', ts: Date.now() } as AgentMessage);
    expect(compactions.length).toBeGreaterThanOrEqual(2);
    expect(compactions[1]?.source).toBe(ADVISORY_COUNCIL_L1_SOURCE);

    // 3. Subsequent normal turn committed compaction must NOT carry council_l1 source.
    rt.send('Normal turn', 'm_normal_compact');
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(2));
    fake.emitStatus({ status: 'compacting', compactionOutcome: 'committed', compactionSessionVerified: true });
    fake.emitComplete({ id: 'r_compact_2', role: 'assistant', content: 'done', ts: Date.now() } as AgentMessage);
    expect(compactions.length).toBeGreaterThanOrEqual(3);
    expect(compactions[2]?.source).toBeUndefined();
  });

  it('forwards completed assistantText to onSubstantiveTurn hook', async () => {
    const fake = makeFakeProvider();
    const rt = makeRuntime(fake.provider);
    await rt.initialize({ sessionName: 'deck_app_brain', cwd: '/tmp', agentType: 'claude-code-sdk' });

    const seen: Array<{ source?: string; assistantText?: string }> = [];
    setAdvisoryCouncilDriftRuntimeHooks({
      onSubstantiveTurn: (_k, opts) => { seen.push(opts ?? {}); },
    });

    rt.send('Check status', 'm_assist_text');
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(1));
    fake.emitComplete({
      id: 'r_assist_text',
      role: 'assistant',
      content: '等 CI 绿了我就合入 dev。',
      ts: Date.now(),
    } as AgentMessage);

    expect(seen).toEqual([{ assistantText: '等 CI 绿了我就合入 dev。' }]);
  });
});
