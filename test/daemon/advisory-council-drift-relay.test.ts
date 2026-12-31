import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import {
  ADVISORY_COUNCIL_L1_SOURCE,
  ADVISORY_DRIFT_SILENT_OK,
  type AdvisoryDriftWatchdogState,
} from '../../shared/advisory-council-drift.js';
import type { ProviderError, ProviderStatusUpdate, ProviderUsageUpdate, ToolCallEvent, TransportProvider } from '../../src/agent/transport-provider.js';
import type { SessionRecord } from '../../src/store/session-store.js';

const mockState = vi.hoisted(() => ({
  routes: new Map<string, string>(),
  emitted: [] as Array<{ sessionId: string; type: string; payload: Record<string, unknown> }>,
  appended: [] as Array<{ sessionId: string; type: string; text?: string }>,
}));

vi.mock('../../src/agent/session-manager.js', () => ({
  resolveSessionName: (sid: string) => mockState.routes.get(sid) ?? null,
  getSessionNameForProvider: (sid: string) => mockState.routes.get(sid) ?? null,
  getProviderSessionIdForSession: () => null,
  getTransportRuntime: () => undefined,
  listTransportRuntimes: () => [],
  isTransportRuntimeBusy: () => false,
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: (sessionId: string, type: string, payload: Record<string, unknown>) => {
      mockState.emitted.push({ sessionId, type, payload });
      return null;
    },
    on: () => () => {},
  },
}));

vi.mock('../../src/daemon/transport-history.js', () => ({
  appendTransportEvent: vi.fn(async (sessionId: string, event: { type: string; text?: string }) => {
    mockState.appended.push({ sessionId, type: event.type, text: event.text });
  }),
}));

import { wireProviderToRelay } from '../../src/daemon/transport-relay.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import {
  AdvisoryCouncilDriftWatchdog,
  __resetAdvisoryCouncilDriftWatchdogForTests,
  type DriftWatchdogStateStore,
} from '../../src/daemon/advisory-council-drift-watchdog.js';
import { __resetSilentDriftAdvisorCapturesForTests } from '../../src/daemon/advisory-council-drift-capture.js';
import * as sessionDispatchMod from '../../src/daemon/session-dispatch.js';

function makeFakeRelayProvider() {
  const deltaListeners: Array<(sid: string, delta: MessageDelta) => void> = [];
  const completeListeners: Array<(sid: string, msg: AgentMessage) => void> = [];
  const errorListeners: Array<(sid: string, err: ProviderError) => void> = [];
  const toolListeners: Array<(sid: string, tool: ToolCallEvent) => void> = [];
  const statusListeners: Array<(sid: string, status: ProviderStatusUpdate) => void> = [];
  const usageListeners: Array<(sid: string, usage: ProviderUsageUpdate) => void> = [];

  const provider: TransportProvider = {
    id: 'fake-relay-drift',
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
    createSession: vi.fn(async () => 'prov-adv-1'),
    endSession: vi.fn(async () => {}),
    onDelta: (cb) => { deltaListeners.push(cb); return () => {}; },
    onComplete: (cb) => { completeListeners.push(cb); return () => {}; },
    onError: (cb) => { errorListeners.push(cb); return () => {}; },
    onToolCall: (cb) => { toolListeners.push(cb); return () => {}; },
    onStatus: (cb) => { statusListeners.push(cb); return () => {}; },
    onUsage: (cb) => { usageListeners.push(cb); return () => {}; },
  };

  return {
    provider,
    emitDelta: (sid: string, delta: MessageDelta) => { for (const cb of deltaListeners) cb(sid, delta); },
    emitComplete: (sid: string, msg: AgentMessage) => { for (const cb of completeListeners) cb(sid, msg); },
    emitError: (sid: string, err: ProviderError) => { for (const cb of errorListeners) cb(sid, err); },
    emitToolCall: (sid: string, tool: ToolCallEvent) => { for (const cb of toolListeners) cb(sid, tool); },
    emitStatus: (sid: string, status: ProviderStatusUpdate) => { for (const cb of statusListeners) cb(sid, status); },
    emitUsage: (sid: string, usage: ProviderUsageUpdate) => { for (const cb of usageListeners) cb(sid, usage); },
  };
}

function makeMemoryStore(): DriftWatchdogStateStore {
  const map = new Map<string, AdvisoryDriftWatchdogState>();
  return {
    get: (k) => (map.has(k) ? { ...map.get(k)! } : null),
    set: (k, v) => { map.set(k, { ...v }); },
  };
}

describe('advisory council drift relay isolation', () => {
  beforeEach(() => {
    mockState.routes.clear();
    mockState.emitted.length = 0;
    mockState.appended.length = 0;
    __resetSilentDriftAdvisorCapturesForTests();
    __resetAdvisoryCouncilDriftWatchdogForTests();
  });

  afterEach(() => {
    __resetSilentDriftAdvisorCapturesForTests();
    __resetAdvisoryCouncilDriftWatchdogForTests();
    vi.restoreAllMocks();
  });

  it('swallows SILENT_OK streaming/segmented/final advisor output, captures final segmented alert over real relay, and restores normal relay after timeout', async () => {
    const fake = makeFakeRelayProvider();
    wireProviderToRelay(fake.provider);
    const advisorName = 'deck_sub_adv1';
    const brainName = 'deck_app_brain';
    mockState.routes.set('prov-adv-1', advisorName);

    const advisorRuntime = new TransportSessionRuntime(fake.provider, advisorName);
    await advisorRuntime.initialize({ sessionName: advisorName, cwd: '/tmp', agentType: 'claude-code-sdk' });

    const brain: SessionRecord = {
      name: brainName,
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
          slots: [{ slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', sessionName: advisorName }],
          driftWatchdogMode: 'on',
          updatedAt: 1000,
        },
      },
    } as SessionRecord;
    const advisor: SessionRecord = {
      name: advisorName,
      projectName: 'app',
      role: 'w1',
      parentSession: brainName,
      agentType: 'codex-sdk',
      state: 'idle',
      projectDir: '/tmp',
      createdAt: 1000,
      updatedAt: 1000,
      transportConfig: {
        pinned: true,
        advisor: { slotId: 'slot_1', roleKey: 'devils_advocate', roleLabel: 'Risk Challenger', parentBrainSession: brainName },
      },
    } as SessionRecord;

    const brainNotices: Array<{ message: string; originSource?: string }> = [];
    vi.spyOn(sessionDispatchMod, 'dispatchSessionMessage').mockImplementation(async (target, message, options) => {
      if (target.name === advisorName) {
        return advisorRuntime.send(message, options.messageId, undefined, undefined, {
          timelineCommitted: true,
          originSource: options.originSource,
        });
      }
      brainNotices.push({ message, originSource: options.originSource });
      return 'sent';
    });

    const emitTimeline = vi.fn();
    const broadcastAlert = vi.fn();
    let now = 200_000_000;
    const watchdog = new AdvisoryCouncilDriftWatchdog({
      getSession: (n) => (n === brainName ? brain : n === advisorName ? advisor : undefined),
      listSessions: () => [brain, advisor],
      stateStore: makeMemoryStore(),
      readDigestContext: async () => ({ summary: 'Working', activeRules: '', recentTurns: [] }),
      emitTimeline,
      broadcastAlert,
      advisorTimeoutMs: 120,
      now: () => now,
      generateAlertId: () => 'adrift_relay_1',
    });

    // 1. SILENT_OK with independent status/usage, streaming deltas, pre-tool final segment, tool call, and final reply -> ZERO public output.
    for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brainName);
    const silentPromise = watchdog.onCompaction(brainName);
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(1));

    fake.emitStatus('prov-adv-1', { status: 'running', label: 'Checking drift' });
    fake.emitUsage('prov-adv-1', { usage: { input_tokens: 40, output_tokens: 5 }, model: 'gpt-5-mini', finalized: true });
    fake.emitDelta('prov-adv-1', { messageId: 'seg_1', delta: 'Inspecting context...', role: 'assistant' });
    fake.emitDelta('prov-adv-1', { messageId: 'seg_1', delta: 'Inspecting context...', role: 'assistant', final: true });
    fake.emitToolCall('prov-adv-1', { id: 'tc_adv_1', name: 'Read', status: 'running' });
    fake.emitToolCall('prov-adv-1', { id: 'tc_adv_1', name: 'Read', status: 'complete' });
    fake.emitComplete('prov-adv-1', {
      id: 'final_1',
      role: 'assistant',
      content: ADVISORY_DRIFT_SILENT_OK,
      ts: now,
      metadata: { usage: { input_tokens: 100, output_tokens: 10 } },
    } as AgentMessage);

    const silentRes = await silentPromise;
    expect(silentRes.triggered).toBe(true);
    expect(silentRes.verdict).toBe('silent_ok');
    expect(mockState.emitted.filter((e) => e.sessionId === advisorName && (e.type === 'assistant.text' || e.type === 'usage.update' || e.type === 'agent.status'))).toHaveLength(0);
    expect(mockState.appended.filter((e) => e.sessionId === advisorName)).toHaveLength(0);
    expect(emitTimeline).not.toHaveBeenCalled();
    expect(brainNotices).toHaveLength(0);

    // 2. Segmented pre-tool non-streaming text followed by final alert JSON -> pre-tool segment ignored, alert captured cleanly.
    now += 40 * 60 * 1000;
    for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brainName);
    const alertPromise = watchdog.onMilestone(brainName);
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(2));

    fake.emitStatus('prov-adv-1', { status: 'running', label: 'Reviewing diff' });
    fake.emitUsage('prov-adv-1', { usage: { input_tokens: 80, output_tokens: 12 }, model: 'gpt-5-mini' });
    fake.emitDelta('prov-adv-1', { messageId: 'seg_2', delta: 'Checking files first.', role: 'assistant', final: true });
    fake.emitComplete('prov-adv-1', {
      id: 'final_2',
      role: 'assistant',
      content: JSON.stringify({ driftClass: 'scope_creep', summary: 'Started editing unrelated modules.' }),
      ts: now,
    } as AgentMessage);

    const alertRes = await alertPromise;
    expect(alertRes.triggered).toBe(true);
    expect(alertRes.verdict).toBe('alert');
    expect(alertRes.alert?.driftClass).toBe('scope_creep');
    expect(mockState.emitted.filter((e) => e.sessionId === advisorName && (e.type === 'assistant.text' || e.type === 'usage.update' || e.type === 'agent.status'))).toHaveLength(0);
    expect(mockState.appended.filter((e) => e.sessionId === advisorName)).toHaveLength(0);
    expect(emitTimeline).toHaveBeenCalledTimes(1);
    expect(brainNotices).toHaveLength(1);
    expect(brainNotices[0]?.originSource).toBe(ADVISORY_COUNCIL_L1_SOURCE);

    // 3. Timeout releases waiter while keeping turn output isolation alive for late SILENT_OK / status / usage.
    expect(watchdog.acknowledgeAlert(brainName, 'adrift_relay_1', now + 1000).ok).toBe(true);
    now += 40 * 60 * 1000;
    for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brainName);
    const timeoutRes = await watchdog.onMilestone(brainName);
    expect(timeoutRes).toEqual({ triggered: false, reason: 'dispatch_failed' });

    fake.emitStatus('prov-adv-1', { status: 'running', label: 'Late status after timeout' });
    fake.emitUsage('prov-adv-1', { usage: { input_tokens: 99, output_tokens: 9 }, model: 'gpt-5-mini', finalized: true });
    fake.emitDelta('prov-adv-1', { messageId: 'late_seg', delta: ADVISORY_DRIFT_SILENT_OK, role: 'assistant', final: true });
    fake.emitComplete('prov-adv-1', {
      id: 'late_timeout',
      role: 'assistant',
      content: ADVISORY_DRIFT_SILENT_OK,
      ts: now + 500,
    } as AgentMessage);

    // Assert BEFORE clearing arrays that late timed-out SILENT_OK leaked ZERO public events or history.
    expect(mockState.emitted.filter((e) => e.sessionId === advisorName && (e.type === 'assistant.text' || e.type === 'usage.update' || e.type === 'agent.status'))).toHaveLength(0);
    expect(mockState.appended.filter((e) => e.sessionId === advisorName)).toHaveLength(0);

    // Subsequent normal turn on the advisor IS relayed publicly as usual.
    mockState.emitted.length = 0;
    mockState.appended.length = 0;
    advisorRuntime.send('Normal human question', 'msg_normal_after_timeout');
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(4));
    fake.emitStatus('prov-adv-1', { status: 'running', label: 'Answering user' });
    fake.emitUsage('prov-adv-1', { usage: { input_tokens: 15, output_tokens: 20 }, model: 'gpt-5-mini', finalized: true });
    fake.emitComplete('prov-adv-1', {
      id: 'normal_reply',
      role: 'assistant',
      content: 'Normal public answer',
      ts: now + 1000,
    } as AgentMessage);

    const publicTexts = mockState.emitted.filter((e) => e.sessionId === advisorName && e.type === 'assistant.text');
    expect(publicTexts).toHaveLength(1);
    expect(publicTexts[0]?.payload.text).toBe('Normal public answer');
    expect(mockState.emitted.filter((e) => e.sessionId === advisorName && e.type === 'usage.update')).toHaveLength(1);
    expect(mockState.appended.filter((e) => e.sessionId === advisorName && e.text === 'Normal public answer')).toHaveLength(1);

    // 4. Error during silent check rejects waiter cleanly with zero public error/text leak, and sets cooldown.
    mockState.emitted.length = 0;
    mockState.appended.length = 0;
    now += 40 * 60 * 1000;
    for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brainName);
    const errPromise = watchdog.onMilestone(brainName);
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(5));
    fake.emitError('prov-adv-1', { code: 'INTERNAL_ERROR', message: 'advisor exploded', recoverable: true });
    expect(await errPromise).toEqual({ triggered: false, reason: 'dispatch_failed' });
    expect(mockState.emitted.filter((e) => e.sessionId === advisorName && (e.type === 'assistant.text' || e.type === 'usage.update' || e.type === 'session.error'))).toHaveLength(0);

    // 5. Timed-out silent turn that NEVER settles is superseded immediately when a new normal turn starts.
    now += 40 * 60 * 1000;
    for (let i = 0; i < 6; i += 1) watchdog.recordSubstantiveTurn(brainName);
    expect(await watchdog.onMilestone(brainName)).toEqual({ triggered: false, reason: 'dispatch_failed' });
    // Cancel pending hung turn cleanly via error? Simulate direct takeover via a fresh normal send.
    fake.emitComplete('prov-adv-1', { id: 'noop', role: 'assistant', content: 'x', ts: now + 1 } as AgentMessage);
    mockState.emitted.length = 0;
    mockState.appended.length = 0;
    advisorRuntime.send('Second normal turn', 'msg_normal_takeover');
    await vi.waitFor(() => expect(fake.provider.send).toHaveBeenCalledTimes(7));
    fake.emitComplete('prov-adv-1', {
      id: 'normal_reply_2',
      role: 'assistant',
      content: 'Second public answer',
      ts: now + 2000,
    } as AgentMessage);
    expect(mockState.emitted.filter((e) => e.sessionId === advisorName && e.type === 'assistant.text' && e.payload.text === 'Second public answer')).toHaveLength(1);
  });
});
