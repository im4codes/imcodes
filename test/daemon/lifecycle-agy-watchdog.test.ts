import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import {
  BACKGROUND_SUBAGENT_WAKE_MODES,
  PROVIDER_CANCEL_ORIGINS,
  PROVIDER_ERROR_CODES,
  type ProviderCapabilities,
  type SessionConfig,
  type TransportProvider,
  type ProviderStatusUpdate,
  type ToolCallEvent,
} from '../../src/agent/transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';

const runtimeRef = vi.hoisted(() => ({ current: undefined as TransportSessionRuntime | undefined }));
const timelineEmitMock = vi.hoisted(() => vi.fn());
const getRecentToolCallEventsMock = vi.hoisted(() => vi.fn<() => any[]>(() => []));
const readByTypesPreferredMock = vi.hoisted(() => vi.fn<() => Promise<any[]>>(async () => []));
const sessionRecordsRef = vi.hoisted(() => new Map<string, any>());
const handoffSessionConversationMock = vi.hoisted(() => vi.fn());
const stopGenRef = vi.hoisted(() => ({ value: 0 }));
const resetTokenRef = vi.hoisted(() => ({ value: 1 }));

vi.mock('../../src/daemon/timeline-store.js', () => ({
  timelineStore: {
    readByTypesPreferred: readByTypesPreferredMock,
    append: vi.fn(),
    cleanup: vi.fn(),
    truncateAll: vi.fn(),
    readPreferred: vi.fn(),
  },
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: timelineEmitMock,
    forgetSession: vi.fn(),
    getRecentToolCallEvents: getRecentToolCallEventsMock,
  },
}));

vi.mock('../../src/context/summary-compressor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/context/summary-compressor.js')>()),
  getStaleSessionCompressionRun: () => null,
  resolveSessionCompressionWatchRuns: () => undefined,
}));

vi.mock('../../src/agent/session-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/agent/session-manager.js')>()),
  getTransportRuntime: () => runtimeRef.current,
}));

vi.mock('../../src/store/session-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/store/session-store.js')>()),
  getSession: (name: string) => sessionRecordsRef.get(name),
}));

vi.mock('../../src/daemon/command-handler.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/daemon/command-handler.js')>()),
  handoffSessionConversation: handoffSessionConversationMock,
  getSessionHandoffStopGeneration: () => stopGenRef.value,
  isSessionResetTokenCurrent: (_name: string, token?: number) => token === undefined || token === resetTokenRef.value,
}));

const {
  reconcileDurableTransportQueues,
  recoverAgyStalledSession,
  resetAgyWatchdogStateForTests,
  runSessionWatchdogRecoverySweep,
  shouldRunGenericSilentActiveTurnRecovery,
} = await import('../../src/daemon/lifecycle.js');
const { CHAT_MESSAGE_ORIGINS, USER_MESSAGE_ORIGIN_FIELDS } = await import('../../shared/chat-message-origin.js');

const SESSION = 'deck_agy_watchdog_brain';

function makeAgyMockProvider() {
  const deltaCbs = new Set<(sid: string, d: MessageDelta) => void>();
  const completeCbs = new Set<(sid: string, m: AgentMessage) => void>();
  const errorCbs = new Set<(sid: string, e: { code: string; message: string; recoverable: boolean }) => void>();
  const statusCbs = new Set<(sid: string, s: ProviderStatusUpdate) => void>();
  const toolCbs = new Set<(sid: string, t: ToolCallEvent) => void>();

  const capabilities: ProviderCapabilities = {
    streaming: true,
    toolCalling: true,
    approval: false,
    sessionRestore: true,
    multiTurn: true,
    attachments: false,
    nativeAgentAdmission: 'session_fence',
    activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
    backgroundSubagentWake: BACKGROUND_SUBAGENT_WAKE_MODES.RUNTIME,
  };

  let activeBackgroundCount = 0;
  let backgroundProgressAt: number | undefined;
  const provider: TransportProvider = {
    id: 'agy-sdk',
    connectionMode: 'local-sdk',
    sessionOwnership: 'provider',
    capabilities,
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    createSession: vi.fn(async () => 'agy-sess-1'),
    endSession: vi.fn(async () => {}),
    send: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    notifyActiveDelegation: vi.fn(async () => AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED),
    getActiveWorkSnapshot: () => (
      activeBackgroundCount > 0
        ? {
            active: true,
            activeWorkCount: activeBackgroundCount,
            activeToolCount: 0,
            backgroundWorkCount: activeBackgroundCount,
            ...(backgroundProgressAt !== undefined ? { lastBackgroundProgressAt: backgroundProgressAt } : {}),
            busyReasons: ['provider_background_work'],
          }
        : null
    ),
    onDelta: (cb) => {
      deltaCbs.add(cb);
      return () => { deltaCbs.delete(cb); };
    },
    onComplete: (cb) => {
      completeCbs.add(cb);
      return () => { completeCbs.delete(cb); };
    },
    onError: (cb) => {
      errorCbs.add(cb);
      return () => { errorCbs.delete(cb); };
    },
    onStatus: (cb) => {
      statusCbs.add(cb);
      return () => { statusCbs.delete(cb); };
    },
    onToolCall: (cb) => {
      toolCbs.add(cb);
      return () => { toolCbs.delete(cb); };
    },
  };

  return {
    provider,
    fireDelta(sid = 'agy-sess-1') {
      for (const cb of deltaCbs) cb(sid, { messageId: 'm1', role: 'assistant', delta: 'ok' });
    },
    fireComplete(sid = 'agy-sess-1') {
      for (const cb of completeCbs) cb(sid, { id: 'm1', sessionId: sid, kind: 'text', role: 'assistant', content: 'done', timestamp: Date.now(), status: 'complete' });
    },
    fireStatus(sid: string, status: ProviderStatusUpdate) {
      for (const cb of statusCbs) cb(sid, status);
    },
    fireTool(sid: string, tool: ToolCallEvent) {
      for (const cb of toolCbs) cb(sid, tool);
    },
    setBackgroundWorkCount(count: number) {
      activeBackgroundCount = count;
    },
    setBackgroundProgressAt(at: number | undefined) {
      backgroundProgressAt = at;
    },
    fireError(sid = 'agy-sess-1') {
      for (const cb of errorCbs) cb(sid, { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'cancelled', recoverable: true });
    },
  };
}

const flushDispatch = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const waitForSendCount = async (sendFn: TransportProvider['send'], expected: number) => {
  const fn = sendFn as ReturnType<typeof vi.fn>;
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    await flushDispatch();
    if (fn.mock.calls.length >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(fn.mock.calls.length).toBeGreaterThanOrEqual(expected);
};

describe('agy stale active-turn watchdog', () => {
  let mock: ReturnType<typeof makeAgyMockProvider>;
  let runtime: TransportSessionRuntime;
  let config: SessionConfig;
  let uniqueCounter = 0;

  beforeEach(async () => {
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAgyWatchdogStateForTests();
    sessionRecordsRef.clear();
    stopGenRef.value = 0;
    resetTokenRef.value = 1;
    handoffSessionConversationMock.mockReset();
    handoffSessionConversationMock.mockResolvedValue(undefined);
    timelineEmitMock.mockReset();
    uniqueCounter += 1;
    const sessionName = `${SESSION}_${uniqueCounter}`;
    config = { sessionKey: sessionName };
    mock = makeAgyMockProvider();
    runtime = new TransportSessionRuntime(mock.provider, sessionName);
    await runtime.initialize(config);
    runtimeRef.current = runtime;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    runtimeRef.current = undefined;
    await runtime.kill().catch(() => {});
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
  });

  it('auto-recovers a hung silent agy-sdk turn after 12 minutes with STALE_WATCHDOG and dispatches system continue once per generation', async () => {
    const t0 = 1_700_100_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    expect(runtime.send('initial prompt', 'cmd-init')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();

    // Tool completed cleanly, then upstream SSE stalled with zero output.
    mock.fireTool('agy-sess-1', { id: 'tool-1', name: 'Read', status: 'running' });
    mock.fireTool('agy-sess-1', { id: 'tool-1', name: 'Read', status: 'completed' });
    expect(runtime.getDiagnosticSnapshot(t0).activeToolCount).toBe(0);

    // Below 12m threshold (including old 3m and 6m thresholds, 7m, 11m, and 11m59.999s): does not recover.
    const initialGen = runtime.getDiagnosticSnapshot(t0).activityGeneration;
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 180_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 360_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 11 * 60_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 719_999)).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    // At 12m threshold: recovers once via STALE_WATCHDOG and dispatches system `continue`.
    nowSpy.mockReturnValue(t0 + 720_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 720_000)).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
    await waitForSendCount(mock.provider.send, 2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('agy-sess-1', expect.objectContaining({
      userMessage: 'continue',
    }));

    expect(timelineEmitMock).toHaveBeenCalledWith(
      config.sessionKey,
      'assistant.text',
      expect.objectContaining({
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_RECOVERED,
        noticeParams: { minutes: 12 },
        streaming: false,
        automation: true,
      }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(timelineEmitMock).toHaveBeenCalledWith(
      config.sessionKey,
      'user.message',
      expect.objectContaining({
        text: 'continue',
        [USER_MESSAGE_ORIGIN_FIELDS.ORIGIN]: CHAT_MESSAGE_ORIGINS.SYSTEM,
      }),
      expect.objectContaining({ source: 'daemon' }),
    );

    // Calling again on the newly dispatched turn at +5s does not re-trigger.
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 725_000)).toBe(false);

    // Bounded to once per activity generation on the SAME runtime even if the previously recovered generation remains active.
    const cancelSpy = vi.spyOn(runtime, 'cancel');
    const sendSpy = vi.spyOn(runtime, 'send');
    cancelSpy.mockClear();
    sendSpy.mockClear();
    vi.spyOn(runtime, 'getDiagnosticSnapshot').mockReturnValue({
      status: 'streaming',
      sending: true,
      pendingCount: 0,
      pendingVersion: 1,
      activeDispatchCount: 1,
      stalePendingRecoveryActive: false,
      providerSessionBound: true,
      lastActivityAt: t0,
      lastActivityAgeMs: 740_000,
      lastProviderOutputAt: t0,
      lastProviderOutputAgeMs: 740_000,
      providerOutputSilenceMs: 740_000,
      unacknowledgedActiveAppendCount: 0,
      oldestUnacknowledgedActiveAppendAt: null,
      activityGeneration: initialGen,
      blockingWorkCount: 0,
      backgroundWorkCount: 0,
      activeToolCount: 0,
      busyReasons: [],
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 740_000)).toBe(false);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('recovers after 12m when unacknowledged active-turn steering prompts wait with zero output, replaying them in order without duplicate user bubbles', async () => {
    const t0 = 1_700_200_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    expect(runtime.send('start task', 'cmd-base')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();

    const tAppend = t0 + 20_000;
    nowSpy.mockReturnValue(tAppend);
    // Provider emitted output right before steering arrived so both silence and append age start at tAppend.
    mock.fireDelta('agy-sess-1');
    expect(runtime.send('steer prompt 1', 'steer-msg-1', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    expect(runtime.send('steer prompt 2', 'steer-msg-2', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    const waitDeadline = Date.now() + 2_000;
    while ((mock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.length < 2 && Date.now() < waitDeadline) {
      await flushDispatch();
    }
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(2);

    // Status pings do not reset output silence or ack the steering prompts.
    mock.fireStatus('agy-sess-1', { status: 'thinking', label: 'Thinking...' });

    // Below 12m threshold (including old 90s / 3m / 6m thresholds and 11m59.999s): does not recover.
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tAppend + 90_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tAppend + 360_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tAppend + 719_999)).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    // At 12m after unacked steering prompt: triggers recovery & replays both in order.
    const drainedTimelineEntries: unknown[] = [];
    const drainedMetaIds: string[] = [];
    runtime.onDrain = (entries, _merged, _count, meta) => {
      drainedTimelineEntries.push(...entries);
      for (const item of meta.entries) drainedMetaIds.push(item.clientMessageId);
    };

    nowSpy.mockReturnValue(tAppend + 720_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tAppend + 720_000)).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
    await waitForSendCount(mock.provider.send, 2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('agy-sess-1', expect.objectContaining({
      userMessage: 'steer prompt 1\n\nsteer prompt 2',
    }));
    expect(timelineEmitMock).toHaveBeenCalledWith(
      config.sessionKey,
      'assistant.text',
      expect.objectContaining({
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_RECOVERED,
        noticeParams: { minutes: 12 },
        streaming: false,
        automation: true,
      }),
      expect.objectContaining({ source: 'daemon' }),
    );
    expect(drainedTimelineEntries).toEqual([]);
    expect(drainedMetaIds).toEqual(['steer-msg-1', 'steer-msg-2']);

    // No `user.message` emitted on replay (not `'continue'` and no duplicate bubble for replayed steers).
    const userMessageCalls = timelineEmitMock.mock.calls.filter(
      ([session, type]) => session === config.sessionKey && type === 'user.message',
    );
    expect(userMessageCalls).toEqual([]);
  });

  it('respects IMCODES_AGY_STALE_ACTIVE_TURN_MS override and never cancels running tools, background work, or active output', async () => {
    const t0 = 1_700_300_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    expect(runtime.send('work with tool', 'cmd-tool')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();

    // Open tool call protects the turn even after 10 minutes of silence.
    mock.fireTool('agy-sess-1', { id: 'tool-open', name: 'Bash', status: 'running' });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 10 * 60_000)).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    // Tool finishes, then a background subagent task stays open -> still protected.
    mock.fireTool('agy-sess-1', { id: 'tool-open', name: 'Bash', status: 'completed' });
    mock.setBackgroundWorkCount(1);
    expect(runtime.getDiagnosticSnapshot(t0 + 10 * 60_000).backgroundWorkCount).toBe(1);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 10 * 60_000)).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    // Background task completes; active delta output clears unacknowledged append and resets silence.
    mock.setBackgroundWorkCount(0);
    expect(runtime.send('steer while streaming', 'steer-stream', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    for (let attempt = 0; attempt < 50 && runtime.getDiagnosticSnapshot(t0).unacknowledgedActiveAppendCount !== 1; attempt++) {
      await flushDispatch();
    }
    expect(runtime.getDiagnosticSnapshot(t0).unacknowledgedActiveAppendCount).toBe(1);
    const tOutput = t0 + 40_000;
    nowSpy.mockReturnValue(tOutput);
    mock.fireDelta('agy-sess-1');
    expect(runtime.getDiagnosticSnapshot(tOutput).unacknowledgedActiveAppendCount).toBe(0);

    // Env override is set to 60s -> honors env override measured from last output tOutput.
    vi.stubEnv('IMCODES_AGY_STALE_ACTIVE_TURN_MS', '60000');
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tOutput + 59_000)).toBe(false);
    nowSpy.mockReturnValue(tOutput + 60_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tOutput + 60_000)).toBe(true);
  });

  it('does not apply agy watchdog to non-agy providers and leaves generic recovery behavior intact', async () => {
    const t0 = 1_700_400_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(t0);
    expect(runtime.send('codex work', 'cmd-codex')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);

    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'codex-sdk' }, t0 + 10 * 60_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'claude-code-sdk' }, t0 + 10 * 60_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'kimi-sdk' }, t0 + 10 * 60_000)).toBe(false);
    expect(shouldRunGenericSilentActiveTurnRecovery({ agentType: 'codex-sdk', providerId: 'codex-sdk' }, false)).toBe(false);
    expect(shouldRunGenericSilentActiveTurnRecovery({ agentType: 'claude-code-sdk', providerId: 'claude-code-sdk' }, false)).toBe(true);
    expect(shouldRunGenericSilentActiveTurnRecovery({ agentType: 'agy-sdk', providerId: 'agy-sdk' }, false)).toBe(false);
    expect(shouldRunGenericSilentActiveTurnRecovery({ agentType: 'agy-sdk', providerId: 'agy-sdk' }, true)).toBe(false);
  });

  it('health poll sweep prevents generic silent-turn fallback from bypassing AGY 30m env override or live background progress, while recovering frozen AGY and generic providers', async () => {
    const t0 = 1_700_450_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
    vi.stubEnv('IMCODES_AGY_STALE_ACTIVE_TURN_MS', String(30 * 60_000));

    expect(runtime.send('long task without open tools', 'cmd-health-sweep')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();
    expect(runtime.getDiagnosticSnapshot(t0).activeToolCount).toBe(0);

    // 1) Custom 30m threshold: at 25m silent with zero open tools, neither AGY nor generic settle cancels the turn.
    const t25 = t0 + 25 * 60_000;
    nowSpy.mockReturnValue(t25);
    const customSweep = await runSessionWatchdogRecoverySweep(
      { name: config.sessionKey, agentType: 'agy-sdk', providerId: 'agy-sdk', state: 'running' },
      t25,
    );
    expect(customSweep).toMatchObject({ agyRecovered: false, genericRecovered: false });
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    // 2) Live background progress (1s ago) past 25m with activeToolCount === 0: health poll leaves it running untouched.
    vi.unstubAllEnvs();
    mock.setBackgroundWorkCount(1);
    mock.setBackgroundProgressAt(t25 - 1_000);
    const liveBgSweep = await runSessionWatchdogRecoverySweep(
      { name: config.sessionKey, agentType: 'agy-sdk', providerId: 'agy-sdk', state: 'running' },
      t25,
    );
    expect(liveBgSweep).toMatchObject({ agyRecovered: false, genericRecovered: false });
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    // 3) Once background progress freezes for 20m, AGY watchdog recovers (not generic fallback).
    const tFrozen = t25 - 1_000 + 20 * 60_000;
    nowSpy.mockReturnValue(tFrozen);
    const frozenSweep = await runSessionWatchdogRecoverySweep(
      { name: config.sessionKey, agentType: 'agy-sdk', providerId: 'agy-sdk', state: 'running' },
      tFrozen,
    );
    expect(frozenSweep).toMatchObject({ agyRecovered: true, genericRecovered: false });
    expect(mock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });

    // 4) Non-AGY generic transport (claude-code-sdk) still uses generic silent-turn recovery at 12m.
    mock.setBackgroundWorkCount(0);
    mock.setBackgroundProgressAt(undefined);
    const genericCancel = vi.fn(async () => undefined);
    const genericSend = vi.fn(async () => {});
    const genericProvider = {
      ...mock.provider,
      id: 'claude-code-sdk',
      cancel: genericCancel,
      send: genericSend,
      getActiveWorkSnapshot: () => null,
    };
    const genericRuntime = new TransportSessionRuntime(genericProvider, `${config.sessionKey}_claude`);
    await genericRuntime.initialize({ sessionKey: `${config.sessionKey}_claude` });
    runtimeRef.current = genericRuntime;
    nowSpy.mockReturnValue(t0);
    expect(genericRuntime.send('claude silent', 'cmd-claude')).toBe('sent');
    await waitForSendCount(genericSend, 1);
    await flushDispatch();
    const tClaude13 = t0 + 13 * 60_000;
    nowSpy.mockReturnValue(tClaude13);
    const claudeSweep = await runSessionWatchdogRecoverySweep(
      { name: `${config.sessionKey}_claude`, agentType: 'claude-code-sdk', providerId: 'claude-code-sdk', state: 'running' },
      tClaude13,
    );
    expect(claudeSweep).toMatchObject({ agyRecovered: false, genericRecovered: true });
    expect(genericCancel).toHaveBeenCalledWith('agy-sess-1', expect.objectContaining({
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    }));
    await genericRuntime.kill().catch(() => {});
  });

  it('protects running tools and phantom background work against unacknowledged steering timeout below 20m and enforces the 20m ceiling', async () => {
    const t0 = 1_700_500_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    // 1) Running tool protects unacknowledged steering at 90s, 12m, and 19m, then recovers cleanly at the 20m ceiling.
    expect(runtime.send('turn with phantom tool', 'cmd-phantom')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();
    mock.fireTool('agy-sess-1', { id: 'tool-phantom', name: 'Bash', status: 'running' });

    const tAppend = t0 + 10_000;
    nowSpy.mockReturnValue(tAppend);
    expect(runtime.send('steer past phantom tool', 'steer-phantom-1', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    for (let i = 0; i < 50 && runtime.getDiagnosticSnapshot(tAppend).unacknowledgedActiveAppendCount !== 1; i++) {
      await flushDispatch();
    }
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tAppend + 90_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tAppend + 12 * 60_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 19 * 60_000)).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    nowSpy.mockReturnValue(t0 + 20 * 60_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 20 * 60_000)).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
    await waitForSendCount(mock.provider.send, 2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('agy-sess-1', expect.objectContaining({
      userMessage: 'steer past phantom tool',
    }));

    // 1b) Phantom/leaked background work without live progress also protects unacknowledged steering below 20m, then recovers at 20m.
    const tBg = t0 + 20 * 60_000 + 5_000;
    nowSpy.mockReturnValue(tBg);
    mock.setBackgroundWorkCount(1);
    mock.setBackgroundProgressAt(undefined);
    expect(runtime.send('steer during background work', 'steer-bg-1', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    for (let i = 0; i < 50 && runtime.getDiagnosticSnapshot(tBg).unacknowledgedActiveAppendCount !== 1; i++) {
      await flushDispatch();
    }
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tBg + 12 * 60_000)).toBe(false);
    nowSpy.mockReturnValue(tBg + 20 * 60_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tBg + 20 * 60_000)).toBe(true);
    await waitForSendCount(mock.provider.send, 3);
    mock.setBackgroundWorkCount(0);

    // 2) Without unacked steering, open tool / phantom backgroundWorkCount still protect at 15m but recover at the 20m ceiling.
    const tCeiling = tBg + 20 * 60_000 + 5_000;
    nowSpy.mockReturnValue(tCeiling);
    mock.fireTool('agy-sess-1', { id: 'tool-hung', name: 'Bash', status: 'running' });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tCeiling + 15 * 60_000)).toBe(false);
    nowSpy.mockReturnValue(tCeiling + 20 * 60_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tCeiling + 20 * 60_000)).toBe(true);

    // 3) Stale reactive thinking / orphan background work with activeDispatchCount=0 cancels before dispatching continue.
    const callOrder: string[] = [];
    const customCancel = vi.fn(async () => { callOrder.push('cancel'); });
    const customSend = vi.fn(() => { callOrder.push('send'); return 'sent' as const; });
    runtimeRef.current = {
      getDiagnosticSnapshot: () => ({
        status: 'thinking',
        sending: false,
        pendingCount: 0,
        pendingVersion: 9,
        activeDispatchCount: 0,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: tCeiling,
        lastActivityAgeMs: 20 * 60_000,
        lastProviderOutputAt: tCeiling,
        lastProviderOutputAgeMs: 20 * 60_000,
        providerOutputSilenceMs: 20 * 60_000,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: 'reactive-orphan-gen',
        blockingWorkCount: 0,
        backgroundWorkCount: 1,
        activeToolCount: 0,
        busyReasons: ['provider_wait'],
      }),
      requeueUnacknowledgedActiveAppendsFront: () => [],
      send: customSend,
      cancel: customCancel,
    } as unknown as TransportSessionRuntime;

    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, tCeiling + 20 * 60_000)).toBe(true);
    expect(callOrder).toEqual(['cancel', 'send']);
    expect(customCancel).toHaveBeenCalledWith({ origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });
  });

  it('never cancels an active background task reporting live progress past 20m-35m, and still recovers once progress freezes for 20m', async () => {
    const t0 = 1_700_550_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    expect(runtime.send('run long vitest suite', 'cmd-long-vitest')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();

    // Background command stays alive while log keeps progressing even though providerSilenceMs is 25m and 35m,
    // and even with an unacked active steering append waiting 22m.
    mock.setBackgroundWorkCount(1);
    mock.setBackgroundProgressAt(t0);
    expect(runtime.send('steer during live suite', 'steer-live-bg', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    for (let i = 0; i < 50 && runtime.getDiagnosticSnapshot(t0).unacknowledgedActiveAppendCount !== 1; i++) {
      await flushDispatch();
    }

    const diagSpy = vi.spyOn(runtime, 'getDiagnosticSnapshot');
    const t25 = t0 + 25 * 60_000;
    nowSpy.mockReturnValue(t25);
    mock.setBackgroundProgressAt(t25 - 10_000);
    expect(runtime.getDiagnosticSnapshot(t25, { sampleBackgroundProgress: true }).lastBackgroundProgressAt).toBe(t25 - 10_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t25)).toBe(false);
    expect(diagSpy).toHaveBeenCalledWith(t25, { sampleBackgroundProgress: true });

    const t35 = t0 + 35 * 60_000;
    nowSpy.mockReturnValue(t35);
    mock.setBackgroundProgressAt(t35 - 5_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t35)).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    // Once background log progress freezes at (t35 - 5s), it stays protected below 20m and recovers at +20m.
    const frozenAt = t35 - 5_000;
    nowSpy.mockReturnValue(frozenAt + 19 * 60_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, frozenAt + 19 * 60_000)).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    nowSpy.mockReturnValue(frozenAt + 20 * 60_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, frozenAt + 20 * 60_000)).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
  });

  it('supports larger IMCODES_AGY_STALE_ACTIVE_TURN_MS overrides such as 30 minutes', async () => {
    const t0 = 1_700_580_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
    vi.stubEnv('IMCODES_AGY_STALE_ACTIVE_TURN_MS', String(30 * 60_000));

    expect(runtime.send('high context long thinking', 'cmd-30m')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();

    // At 12m, 20m, and 29m: must NOT recover when configured to 30m.
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 12 * 60_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 29 * 60_000)).toBe(false);
    expect(mock.provider.cancel).not.toHaveBeenCalled();

    nowSpy.mockReturnValue(t0 + 30 * 60_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 30 * 60_000)).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
  });

  it('does not permanently blacklist an activity generation when recovery send or cancel fails; retries after cooldown up to cap', async () => {
    const t0 = 1_700_600_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
    let sendResult: 'queued' | 'dropped' = 'dropped';
    let cancelImpl = vi.fn(async () => undefined);
    const sendSpy = vi.fn(() => sendResult);
    const gen = 'retry-gen-p1-2';

    runtimeRef.current = {
      getDiagnosticSnapshot: () => ({
        status: 'streaming',
        sending: true,
        pendingCount: 0,
        pendingVersion: 1,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 720_000,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 720_000,
        providerOutputSilenceMs: 720_000,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: gen,
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      requeueUnacknowledgedActiveAppendsFront: () => [],
      send: sendSpy,
      cancel: cancelImpl,
    } as unknown as TransportSessionRuntime;

    // Attempt 1 fails because send returns dropped -> returns false without completing generation.
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 720_000)).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Cooldown prevents immediate retry stampede before 60s.
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 750_000)).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Attempt 2 after cooldown: send succeeds, cancel throws -> still eligible for final retry after cooldown.
    sendResult = 'queued';
    cancelImpl = vi.fn(async () => { throw new Error('transient disconnect'); });
    (runtimeRef.current as unknown as { cancel: typeof cancelImpl }).cancel = cancelImpl;
    nowSpy.mockReturnValue(t0 + 780_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 780_000)).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(cancelImpl).toHaveBeenCalledTimes(1);

    // Attempt 3 after cooldown succeeds -> marks generation complete and deduplicates thereafter.
    const okCancel = vi.fn(async () => undefined);
    (runtimeRef.current as unknown as { cancel: typeof okCancel }).cancel = okCancel;
    nowSpy.mockReturnValue(t0 + 840_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 840_000)).toBe(true);
    expect(okCancel).toHaveBeenCalledWith({ origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });

    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 900_000)).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(3);
  });

  it('recovers at 12m (not 20m) via real AgyAcpProvider.getActiveWorkSnapshot when ACP tool errors without a GENERIC transcript row', async () => {
    const { AgyAcpProvider } = await import('../../src/agent/providers/agy-acp.js');
    const t0 = 1_700_650_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    const provider = new AgyAcpProvider();
    const realSend = vi.fn(async () => {});
    const realCancel = vi.fn(async () => {});
    const acpSessionId = 'acp-err-watchdog-1';
    const sessionKey = `${config.sessionKey}_real_acp_err`;

    vi.spyOn(provider, 'connect').mockResolvedValue(undefined);
    vi.spyOn(provider, 'createSession').mockImplementation(async () => {
      const sessions = (provider as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions;
      sessions.set(sessionKey, {
        routeId: sessionKey,
        acpSessionId,
        cwd: process.cwd(),
        model: 'model-a',
        promptInFlight: false,
        replaying: false,
        turnGeneration: 0,
        settledGeneration: 0,
        activePromptGenerations: new Set<number>(),
        activePromptAdmissions: new Set<string>(),
        pendingDeltas: '',
        currentText: '',
        currentMessageId: null,
        toolCalls: new Map(),
        emittedToolSignatures: new Map(),
        lastStatusSignature: null,
      });
      (provider as unknown as { registerAcpRoute: (acpId: string, rId: string) => void }).registerAcpRoute(acpSessionId, sessionKey);
      return sessionKey;
    });
    vi.spyOn(provider, 'send').mockImplementation(async (sid) => {
      const sessions = (provider as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions;
      const st = sessions.get(sid);
      if (st) st.promptInFlight = true;
      await realSend(sid);
    });
    vi.spyOn(provider, 'cancel').mockImplementation(async (sid, opts) => {
      await realCancel(sid, opts);
    });
    vi.spyOn(provider, 'notifyActiveDelegation').mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);

    const realRuntime = new TransportSessionRuntime(provider, sessionKey);
    runtimeRef.current = realRuntime;
    await realRuntime.initialize({ sessionKey, sessionName: sessionKey, cwd: process.cwd(), agentId: 'agy-sdk' });

    try {
      expect(realRuntime.send('run remote check', 'cmd-acp-err')).toBe('sent');
      await waitForSendCount(realSend, 1);
      await flushDispatch();

      const state = (provider as unknown as { sessions: Map<string, Record<string, unknown>> }).sessions.get(sessionKey)!;
      (provider as unknown as { handleAgyTranscriptRow: (...args: unknown[]) => void }).handleAgyTranscriptRow(
        sessionKey,
        state,
        acpSessionId,
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          tool_calls: [{ name: 'mcp_imcodes-memory_exec_remote', args: { machine: 'm1', command: 'uname' } }],
        },
      );
      const handleSessionUpdate = (provider as unknown as { handleSessionUpdate: (n: unknown) => void }).handleSessionUpdate.bind(provider);
      handleSessionUpdate({
        sessionId: acpSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-exec-err-1',
          title: 'MCP Tool exec_remote',
          status: 'in_progress',
          rawInput: { machine: 'm1', command: 'uname' },
        },
      });
      expect(realRuntime.getDiagnosticSnapshot(t0).activeToolCount).toBe(1);

      // ACP tool fails with validation_failed and Antigravity stalls silently without emitting a GENERIC row.
      handleSessionUpdate({
        sessionId: acpSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-exec-err-1',
          status: 'failed',
        },
      });
      expect(realRuntime.getDiagnosticSnapshot(t0).activeToolCount).toBe(0);

      // Human queues an active-turn steering message at 11m (would previously wedge until 20m if activeToolCount === 1).
      const t11 = t0 + 11 * 60_000;
      nowSpy.mockReturnValue(t11);
      expect(realRuntime.send('follow up during stall', 'steer-after-acp-err', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        timelineCommitted: true,
      })).toBe('queued');
      for (let i = 0; i < 50 && realRuntime.getDiagnosticSnapshot(t11).unacknowledgedActiveAppendCount !== 1; i++) {
        await flushDispatch();
      }

      // Below 12m: still protected.
      expect(await recoverAgyStalledSession({ name: sessionKey, agentType: 'agy-sdk' }, t0 + 11 * 60_000 + 59_000)).toBe(false);
      expect(realCancel).not.toHaveBeenCalled();

      // At 12m (NOT delayed to 20m!): watchdog fires, cancels wedged turn, and replays unacked steering append.
      const t12 = t0 + 12 * 60_000;
      nowSpy.mockReturnValue(t12);
      expect(await recoverAgyStalledSession({ name: sessionKey, agentType: 'agy-sdk' }, t12)).toBe(true);
      expect(realCancel).toHaveBeenCalledWith(sessionKey, { origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });
    } finally {
      await realRuntime.kill().catch(() => {});
      await provider.disconnect().catch(() => {});
    }
  });

  it('hands off non-incognito stalled agy-sdk sessions with forceAutoContinue and guards against concurrent duplicate handoffs', async () => {
    const t0 = 1_700_700_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);
    const rec = {
      name: config.sessionKey,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
      sessionInstanceId: 'inst-wd-1',
    };
    sessionRecordsRef.set(config.sessionKey, rec);

    expect(runtime.send('initial prompt', 'cmd-handoff-1')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();

    let resolveHandoff!: () => void;
    handoffSessionConversationMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveHandoff = resolve; }),
    );

    const t12 = t0 + 12 * 60_000;
    nowSpy.mockReturnValue(t12);
    const p1 = recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t12);
    const p2 = recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t12 + 1_000);
    await flushDispatch();
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
    expect(await p2).toBe(false);
    resolveHandoff();
    expect(await p1).toBe(true);

    expect(handoffSessionConversationMock).toHaveBeenCalledWith(
      rec,
      undefined,
      undefined,
      expect.objectContaining({
        forceAutoContinue: true,
        preservePendingMessages: true,
        cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
        noticeParams: { minutes: 12 },
      }),
    );
    // Did not fall back to cancel + continue in the old session.
    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
  });

  it('falls back to cancel + continue for incognito sessions and when handoff throws without losing replayed unacked appends', async () => {
    const t0 = 1_700_750_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(t0);

    // 1) Incognito session -> skips handoff, emits AGY_WATCHDOG_RECOVERED, runs cancel + continue.
    sessionRecordsRef.set(config.sessionKey, {
      name: config.sessionKey,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
      incognito: true,
    });
    expect(runtime.send('incognito work', 'cmd-incog')).toBe('sent');
    await waitForSendCount(mock.provider.send, 1);
    await flushDispatch();

    nowSpy.mockReturnValue(t0 + 12 * 60_000);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 12 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();
    expect(mock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', { origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });
    await waitForSendCount(mock.provider.send, 2);
    expect(mock.provider.send).toHaveBeenLastCalledWith('agy-sess-1', expect.objectContaining({ userMessage: 'continue' }));

    // 2) Non-incognito session where handoff throws with an unacked steering prompt -> falls back cleanly & replays append without duplicate continue.
    const failSession = `${config.sessionKey}_handoff_err`;
    const failMock = makeAgyMockProvider();
    const failRuntime = new TransportSessionRuntime(failMock.provider, failSession);
    await failRuntime.initialize({ sessionKey: failSession });
    runtimeRef.current = failRuntime;
    sessionRecordsRef.set(failSession, {
      name: failSession,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
    });
    try {
      nowSpy.mockReturnValue(t0);
      expect(failRuntime.send('work before handoff fail', 'cmd-fail-base')).toBe('sent');
      await waitForSendCount(failMock.provider.send, 1);
      await flushDispatch();
      expect(failRuntime.send('keep this steer', 'steer-keep-1', undefined, undefined, {
        deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
        timelineCommitted: true,
      })).toBe('queued');
      for (let i = 0; i < 50 && failRuntime.getDiagnosticSnapshot(t0).unacknowledgedActiveAppendCount !== 1; i++) {
        await flushDispatch();
      }
      handoffSessionConversationMock.mockRejectedValueOnce(new Error('handoff launch failed'));
      timelineEmitMock.mockClear();

      nowSpy.mockReturnValue(t0 + 12 * 60_000);
      expect(await recoverAgyStalledSession({ name: failSession, agentType: 'agy-sdk' }, t0 + 12 * 60_000)).toBe(true);
      expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
      expect(failMock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', { origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG });
      await waitForSendCount(failMock.provider.send, 2);
      expect(failMock.provider.send).toHaveBeenLastCalledWith('agy-sess-1', expect.objectContaining({
        userMessage: 'keep this steer',
      }));
      expect(timelineEmitMock).toHaveBeenCalledWith(
        failSession,
        'assistant.text',
        expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_RECOVERED }),
        expect.objectContaining({ source: 'daemon' }),
      );
    } finally {
      await failRuntime.kill().catch(() => {});
    }
  });

  it('enforces per-session sliding-window cooldown and limit across fresh activity generations', async () => {
    const t0 = 1_700_800_000_000;
    const rec = {
      name: config.sessionKey,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
      sessionInstanceId: 'inst-rate-1',
    };
    sessionRecordsRef.set(config.sessionKey, rec);

    let currentGen = 'gen-1';
    const cancelSpy = vi.fn(async () => undefined);
    const sendSpy = vi.fn(() => 'sent' as const);
    runtimeRef.current = {
      getDiagnosticSnapshot: () => ({
        status: 'streaming',
        sending: true,
        pendingCount: 0,
        pendingVersion: 1,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 720_000,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 720_000,
        providerOutputSilenceMs: 720_000,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: currentGen,
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      requeueUnacknowledgedActiveAppendsFront: () => [],
      send: sendSpy,
      cancel: cancelSpy,
    } as unknown as TransportSessionRuntime;

    // 1) t=0m: 1st handoff allowed.
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);

    // 2) t=3m (new generation, inside 5m cooldown): blocked -> falls back to cancel + continue with limit notice.
    currentGen = 'gen-2';
    timelineEmitMock.mockClear();
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 3 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(timelineEmitMock).toHaveBeenCalledWith(
      config.sessionKey,
      'assistant.text',
      expect.objectContaining({
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_LIMIT_REACHED,
        noticeParams: { limit: 2, minutes: 30 },
      }),
      expect.objectContaining({ source: 'daemon' }),
    );

    // 3) t=6m (new generation, past 5m cooldown, 1/2 in 30m window): 2nd handoff allowed.
    currentGen = 'gen-3';
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 6 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(2);

    // 4) t=15m (new generation, past 5m cooldown, 2/2 in 30m window): blocked -> falls back with limit notice.
    currentGen = 'gen-4';
    timelineEmitMock.mockClear();
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 15 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(2);
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(timelineEmitMock).toHaveBeenCalledWith(
      config.sessionKey,
      'assistant.text',
      expect.objectContaining({
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_LIMIT_REACHED,
        noticeParams: { limit: 2, minutes: 30 },
      }),
      expect.objectContaining({ source: 'daemon' }),
    );

    // 5) t=31m (oldest handoff at t=0m expired past 30m window, only t=6m remains): handoff allowed again.
    currentGen = 'gen-5';
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 31 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(3);
  });

  it('TransportSessionRuntime.kill with cancelOrigin and preserveTransportQueue cancels before endSession without draining pending work into the dying session', async () => {
    const order: string[] = [];
    const customMock = makeAgyMockProvider();
    customMock.provider.cancel = vi.fn(async (sid, opts) => {
      order.push(`cancel:${opts?.origin}`);
      customMock.fireError(sid);
    });
    customMock.provider.endSession = vi.fn(async () => {
      order.push('endSession');
    });

    const killSessionName = `${config.sessionKey}_kill_handoff`;
    const killRuntime = new TransportSessionRuntime(customMock.provider, killSessionName);
    await killRuntime.initialize({ sessionKey: killSessionName });
    expect(killRuntime.send('stalled turn', 'cmd-kill-base')).toBe('sent');
    await waitForSendCount(customMock.provider.send, 1);
    expect(killRuntime.send('queued during stall', 'cmd-kill-q1')).toBe('queued');
    expect(killRuntime.pendingCount).toBe(1);

    await killRuntime.kill({
      preserveTransportQueue: true,
      cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });

    expect(order).toEqual([`cancel:${PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG}`, 'endSession']);
    // Queued message must NOT have been drained into the dying old session.
    expect(customMock.provider.send).toHaveBeenCalledTimes(1);
    // Durable SQLite queue entry survives kill(preserveTransportQueue: true).
    const { getTransportQueueStore } = await import('../../src/daemon/transport-queue-store.js');
    const snap = getTransportQueueStore().readSnapshot(killSessionName);
    expect(snap.pendingMessageEntries.map((e) => e.clientMessageId)).toContain('cmd-kill-q1');
  });

  it('tracks generation dedup per runtime instance so fresh runtime generation=1 can still recover and hit sliding window', async () => {
    const t0 = 1_700_900_000_000;
    const rec = {
      name: config.sessionKey,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
      sessionInstanceId: 'inst-per-rt-1',
    };
    sessionRecordsRef.set(config.sessionKey, rec);

    const makeGenOneRuntime = () => ({
      getDiagnosticSnapshot: () => ({
        status: 'streaming',
        sending: true,
        pendingCount: 0,
        pendingVersion: 1,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 720_000,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 720_000,
        providerOutputSilenceMs: 720_000,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: `session:${config.sessionKey}:1`,
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      requeueUnacknowledgedActiveAppendsFront: () => [],
      send: vi.fn(() => 'sent' as const),
      cancel: vi.fn(async () => undefined),
    });

    const rtA = makeGenOneRuntime();
    const rtB = makeGenOneRuntime();
    const rtC = makeGenOneRuntime();
    const rtD = makeGenOneRuntime();

    // Runtime A gen=1 -> 1st handoff allowed; duplicate call on same rtA is skipped.
    runtimeRef.current = rtA as unknown as TransportSessionRuntime;
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(true);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 10_000)).toBe(false);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);

    // Runtime B ALSO at gen=1, past 5m cooldown -> 2nd handoff ALLOWED (not poisoned by rtA gen=1!).
    runtimeRef.current = rtB as unknown as TransportSessionRuntime;
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 6 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(2);

    // Runtime C ALSO at gen=1, inside 30m window (2/2 used) -> blocked by sliding window, falls back with limit notice.
    runtimeRef.current = rtC as unknown as TransportSessionRuntime;
    timelineEmitMock.mockClear();
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 15 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(2);
    expect(rtC.send).toHaveBeenCalledTimes(1);
    expect(timelineEmitMock).toHaveBeenCalledWith(
      config.sessionKey,
      'assistant.text',
      expect.objectContaining({ noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_LIMIT_REACHED }),
      expect.anything(),
    );

    // Runtime D ALSO at gen=1, after oldest ages past 30m -> handoff allowed again!
    runtimeRef.current = rtD as unknown as TransportSessionRuntime;
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 31 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(3);
  });

  it('recovers post-teardown launch failures and continuation failures exactly once across ticks', async () => {
    const t0 = 1_700_950_000_000;
    const rec = {
      name: config.sessionKey,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
      sessionInstanceId: 'inst-recover-1',
    };
    sessionRecordsRef.set(config.sessionKey, rec);

    const stalledOld = {
      getDiagnosticSnapshot: () => ({
        status: 'streaming',
        sending: true,
        pendingCount: 0,
        pendingVersion: 1,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 720_000,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 720_000,
        providerOutputSilenceMs: 720_000,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: 'session:recover:1',
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      requeueUnacknowledgedActiveAppendsFront: () => [],
      send: vi.fn(() => 'sent' as const),
      cancel: vi.fn(async () => undefined),
    };

    // Case A: failed_post_teardown (old runtime deleted, initialize threw) -> retries even while runtime is undefined!
    runtimeRef.current = stalledOld as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      runtimeRef.current = undefined;
      opts?.onOutcome?.({ status: 'failed_post_teardown', error: new Error('init boom') });
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);
    expect(runtimeRef.current).toBeUndefined();

    // Inside cooldown -> does not retry yet.
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 30_000)).toBe(false);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);

    // After 60s cooldown -> retries controlled handoff even with runtime=undefined and empty queue, succeeds once.
    const freshRt = {
      sending: false,
      pendingCount: 0,
      getDiagnosticSnapshot: () => ({
        status: 'idle',
        sending: false,
        pendingCount: 0,
        pendingVersion: 0,
        activeDispatchCount: 0,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0 + 60_000,
        lastActivityAgeMs: 0,
        lastProviderOutputAt: t0 + 60_000,
        lastProviderOutputAgeMs: 0,
        providerOutputSilenceMs: 0,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: 'session:recover:0',
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      send: vi.fn(() => 'sent' as const),
      cancel: vi.fn(async () => undefined),
    };
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      runtimeRef.current = freshRt as unknown as TransportSessionRuntime;
      opts?.onOutcome?.({ status: 'completed' });
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(2);

    // Case B: continuation_failed (new runtime alive but idle, send threw on 1st call) -> retries continuation ONCE on next tick.
    const contFailSession = `${config.sessionKey}_cont_fail`;
    const contRec = { ...rec, name: contFailSession, sessionInstanceId: 'inst-cont-1' };
    sessionRecordsRef.set(contFailSession, contRec);
    const sendMock = vi.fn()
      .mockReturnValueOnce('sent' as const);
    const newIdleRt = {
      sending: false,
      pendingCount: 0,
      getDiagnosticSnapshot: () => ({
        status: 'idle',
        sending: false,
        pendingCount: 0,
        pendingVersion: 0,
        activeDispatchCount: 0,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 0,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 0,
        providerOutputSilenceMs: 0,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: 'session:cont:0',
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      send: sendMock,
      cancel: vi.fn(async () => undefined),
    };
    const stalledOldB = {
      ...stalledOld,
    };
    runtimeRef.current = stalledOldB as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      runtimeRef.current = newIdleRt as unknown as TransportSessionRuntime;
      opts?.onOutcome?.({ status: 'continuation_failed', error: new Error('send boom') });
    });
    expect(await recoverAgyStalledSession({ name: contFailSession, agentType: 'agy-sdk' }, t0)).toBe(false);
    expect(sendMock).not.toHaveBeenCalled();

    expect(await recoverAgyStalledSession({ name: contFailSession, agentType: 'agy-sdk' }, t0 + 60_000)).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(
      expect.stringMatching(/^Continue the interrupted work\.\n\nWatchdog recovery note: the previous conversation stalled and was handed off after 12 minute\(s\) without output\./),
      expect.stringMatching(/^auto-agy-handoff-continue-retry:/),
      undefined,
      undefined,
      expect.objectContaining({ messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM }),
    );
    // Subsequent tick does not send a second time.
    expect(await recoverAgyStalledSession({ name: contFailSession, agentType: 'agy-sdk' }, t0 + 120_000)).toBe(false);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it('never falls back to cancel/continue after /stop reject or session instance replacement, while genuine pre-teardown failure still falls back', async () => {
    const t0 = 1_700_980_000_000;
    const baseRec = {
      name: config.sessionKey,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
      sessionInstanceId: 'inst-guard-1',
    };
    const makeStalled = () => ({
      getDiagnosticSnapshot: () => ({
        status: 'streaming',
        sending: true,
        pendingCount: 0,
        pendingVersion: 1,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 720_000,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 720_000,
        providerOutputSilenceMs: 720_000,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: 'session:guard:1',
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      requeueUnacknowledgedActiveAppendsFront: () => [],
      send: vi.fn(() => 'sent' as const),
      cancel: vi.fn(async () => undefined),
    });

    // 1) /stop during handoff followed by rejection -> ZERO cancel/continue!
    sessionRecordsRef.set(config.sessionKey, baseRec);
    const rt1 = makeStalled();
    runtimeRef.current = rt1 as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async () => {
      stopGenRef.value += 1;
      throw new Error('stopped during relaunch');
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);
    expect(rt1.cancel).not.toHaveBeenCalled();
    expect(rt1.send).not.toHaveBeenCalled();

    // 2) Same-name session replaced with inst-guard-2 during handoff followed by rejection -> ZERO touch on successor!
    resetAgyWatchdogStateForTests();
    stopGenRef.value = 0;
    sessionRecordsRef.set(config.sessionKey, baseRec);
    const rt2 = makeStalled();
    const successorRt = makeStalled();
    runtimeRef.current = rt2 as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async () => {
      sessionRecordsRef.set(config.sessionKey, { ...baseRec, sessionInstanceId: 'inst-guard-2' });
      runtimeRef.current = successorRt as unknown as TransportSessionRuntime;
      throw new Error('owner changed');
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);
    expect(rt2.cancel).not.toHaveBeenCalled();
    expect(rt2.send).not.toHaveBeenCalled();
    expect(successorRt.cancel).not.toHaveBeenCalled();
    expect(successorRt.send).not.toHaveBeenCalled();

    // 3) Control: genuine pre-teardown failure with unchanged owner/stopGeneration -> falls back cleanly on original runtime.
    resetAgyWatchdogStateForTests();
    stopGenRef.value = 0;
    sessionRecordsRef.set(config.sessionKey, baseRec);
    const rt3 = makeStalled();
    runtimeRef.current = rt3 as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      opts?.onOutcome?.({ status: 'failed_pre_teardown', error: new Error('queue conflict') });
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(true);
    expect(rt3.send).toHaveBeenCalledTimes(1);
    expect(rt3.send).toHaveBeenCalledWith(
      'continue',
      expect.any(String),
      undefined,
      undefined,
      expect.objectContaining({ messageOrigin: CHAT_MESSAGE_ORIGINS.SYSTEM }),
    );
  });

  it('binds pending continuation retries to resetToken, runtimeEpoch, and targetRuntime so manual /clear or idle /handoff cannot be woken by stale watchdog retries', async () => {
    const t0 = 1_701_000_000_000;
    const baseRec = {
      name: config.sessionKey,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
      sessionInstanceId: 'inst-bind-1',
      runtimeEpoch: 'ep-1',
    };
    const makeIdle = () => ({
      sending: false,
      pendingCount: 0,
      getDiagnosticSnapshot: () => ({
        status: 'idle',
        sending: false,
        pendingCount: 0,
        pendingVersion: 0,
        activeDispatchCount: 0,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 0,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 0,
        providerOutputSilenceMs: 0,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: 'session:bind:0',
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      send: vi.fn(() => 'sent' as const),
      cancel: vi.fn(async () => undefined),
    });
    const makeStalled = (gen: string) => ({
      getDiagnosticSnapshot: () => ({
        status: 'streaming',
        sending: true,
        pendingCount: 0,
        pendingVersion: 1,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 720_000,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 720_000,
        providerOutputSilenceMs: 720_000,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: gen,
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      requeueUnacknowledgedActiveAppendsFront: () => [],
      send: vi.fn(() => 'sent' as const),
      cancel: vi.fn(async () => undefined),
    });

    // 1) Manual /clear allocates new resetToken + rotates runtimeEpoch + swaps runtime (stopGeneration UNCHANGED) -> NO stale continue!
    sessionRecordsRef.set(config.sessionKey, baseRec);
    resetTokenRef.value = 10;
    const oldTarget1 = makeIdle();
    const afterClearRt = makeIdle();
    runtimeRef.current = makeStalled('session:bind:1') as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      sessionRecordsRef.set(config.sessionKey, { ...baseRec, runtimeEpoch: 'ep-1-new' });
      runtimeRef.current = oldTarget1 as unknown as TransportSessionRuntime;
      opts?.onOutcome?.({
        status: 'continuation_failed',
        error: new Error('send boom'),
        resetToken: 10,
        targetRuntimeEpoch: 'ep-1-new',
        targetRuntime: oldTarget1,
      });
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);

    // User runs manual /clear (same sessionInstanceId, same stopGeneration, new resetToken & runtimeEpoch & runtime).
    resetTokenRef.value = 11;
    sessionRecordsRef.set(config.sessionKey, { ...baseRec, runtimeEpoch: 'ep-clear-2' });
    runtimeRef.current = afterClearRt as unknown as TransportSessionRuntime;
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 60_000)).toBe(false);
    expect(afterClearRt.send).not.toHaveBeenCalled();
    expect(oldTarget1.send).not.toHaveBeenCalled();

    // 2) Epoch rotation alone (even if token mock stays unchanged) -> NO stale continue!
    resetAgyWatchdogStateForTests();
    resetTokenRef.value = 20;
    sessionRecordsRef.set(config.sessionKey, baseRec);
    const oldTarget2 = makeIdle();
    const afterHandoffRt = makeIdle();
    runtimeRef.current = makeStalled('session:bind:2') as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      runtimeRef.current = oldTarget2 as unknown as TransportSessionRuntime;
      opts?.onOutcome?.({
        status: 'continuation_failed',
        error: new Error('send boom'),
        resetToken: 20,
        targetRuntimeEpoch: 'ep-1',
        targetRuntime: oldTarget2,
      });
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);
    sessionRecordsRef.set(config.sessionKey, { ...baseRec, runtimeEpoch: 'ep-manual-handoff' });
    runtimeRef.current = afterHandoffRt as unknown as TransportSessionRuntime;
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 60_000)).toBe(false);
    expect(afterHandoffRt.send).not.toHaveBeenCalled();

    // 3) Same resetToken + runtimeEpoch + targetRuntime object -> retries continuation once!
    resetAgyWatchdogStateForTests();
    resetTokenRef.value = 30;
    sessionRecordsRef.set(config.sessionKey, baseRec);
    const stableTarget = makeIdle();
    runtimeRef.current = makeStalled('session:bind:3') as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      runtimeRef.current = stableTarget as unknown as TransportSessionRuntime;
      opts?.onOutcome?.({
        status: 'continuation_failed',
        error: new Error('send boom'),
        resetToken: 30,
        targetRuntimeEpoch: 'ep-1',
        targetRuntime: stableTarget,
      });
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 60_000)).toBe(true);
    expect(stableTarget.send).toHaveBeenCalledTimes(1);
  });

  it('clears exhausted pending recoveries, clears stale relaunch when runtime reappears, and transitions missing-runtime continuation to relaunch', async () => {
    const t0 = 1_701_050_000_000;
    const baseRec = {
      name: config.sessionKey,
      projectName: 'agy_watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      state: 'running',
      projectDir: '/tmp/agy-wd',
      sessionInstanceId: 'inst-term-1',
      runtimeEpoch: 'ep-term-1',
    };
    const makeStalled = (gen: string) => ({
      getDiagnosticSnapshot: () => ({
        status: 'streaming',
        sending: true,
        pendingCount: 0,
        pendingVersion: 1,
        activeDispatchCount: 1,
        stalePendingRecoveryActive: false,
        providerSessionBound: true,
        lastActivityAt: t0,
        lastActivityAgeMs: 720_000,
        lastProviderOutputAt: t0,
        lastProviderOutputAgeMs: 720_000,
        providerOutputSilenceMs: 720_000,
        unacknowledgedActiveAppendCount: 0,
        oldestUnacknowledgedActiveAppendAt: null,
        activityGeneration: gen,
        blockingWorkCount: 0,
        backgroundWorkCount: 0,
        activeToolCount: 0,
        busyReasons: [],
      }),
      requeueUnacknowledgedActiveAppendsFront: () => [],
      send: vi.fn(() => 'sent' as const),
      cancel: vi.fn(async () => undefined),
    });

    // 1) failed_post_teardown exhausts 3 attempts -> pending cleared so a subsequent live runtime stalling is NOT blocked forever!
    sessionRecordsRef.set(config.sessionKey, baseRec);
    resetTokenRef.value = 1;
    runtimeRef.current = makeStalled('session:term:1') as unknown as TransportSessionRuntime;
    handoffSessionConversationMock
      .mockImplementationOnce(async (_r, _l, _t, opts) => {
        runtimeRef.current = undefined;
        opts?.onOutcome?.({ status: 'failed_post_teardown', error: new Error('fail-1'), resetToken: 1 });
      })
      .mockImplementationOnce(async (_r, _l, _t, opts) => {
        resetTokenRef.value = 2;
        opts?.onOutcome?.({ status: 'failed_post_teardown', error: new Error('fail-2'), resetToken: 2 });
      })
      .mockImplementationOnce(async (_r, _l, _t, opts) => {
        resetTokenRef.value = 3;
        opts?.onOutcome?.({ status: 'failed_post_teardown', error: new Error('fail-3'), resetToken: 3 });
      });

    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 60_000)).toBe(false);
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 120_000)).toBe(false);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(3);

    // Later, a fresh runtime appears for the same sessionInstanceId and stalls -> normal watchdog proceeds unobstructed!
    const recoveredRt = makeStalled('session:term:new-1');
    runtimeRef.current = recoveredRt as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      opts?.onOutcome?.({ status: 'completed' });
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 31 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(4);

    // 2) Pending relaunch cleared immediately when a live runtime reappears externally -> normal stall detection recovers it!
    resetAgyWatchdogStateForTests();
    resetTokenRef.value = 4;
    sessionRecordsRef.set(config.sessionKey, baseRec);
    runtimeRef.current = makeStalled('session:term:2') as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      runtimeRef.current = undefined;
      opts?.onOutcome?.({ status: 'failed_post_teardown', error: new Error('init-fail'), resetToken: 4 });
    });
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);

    // External recovery brings up a new runtime for the same instance which stalls past threshold.
    const externalRt = makeStalled('session:term:ext-1');
    runtimeRef.current = externalRt as unknown as TransportSessionRuntime;
    handoffSessionConversationMock.mockImplementationOnce(async (_r, _l, _t, opts) => {
      opts?.onOutcome?.({ status: 'completed' });
    });
    // Even inside the 60s pending cooldown, reappeared runtime clears pending relaunch and runs normal watchdog!
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 6 * 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(6);

    // 3) continuation_failed whose runtime disappears before next tick transitions to relaunch (inheriting attempts & cooldown) and succeeds!
    resetAgyWatchdogStateForTests();
    resetTokenRef.value = 5;
    sessionRecordsRef.set(config.sessionKey, baseRec);
    const vanishedTarget = {
      sending: false,
      pendingCount: 0,
      send: vi.fn(() => 'sent' as const),
      cancel: vi.fn(async () => undefined),
    };
    runtimeRef.current = makeStalled('session:term:3') as unknown as TransportSessionRuntime;
    handoffSessionConversationMock
      .mockImplementationOnce(async (_r, _l, _t, opts) => {
        runtimeRef.current = vanishedTarget as unknown as TransportSessionRuntime;
        opts?.onOutcome?.({
          status: 'continuation_failed',
          error: new Error('runtime dropped'),
          resetToken: 5,
          targetRuntimeEpoch: 'ep-term-1',
          targetRuntime: vanishedTarget,
        });
      })
      .mockImplementationOnce(async (_r, _l, _t, opts) => {
        runtimeRef.current = makeStalled('session:term:rebuilt-1') as unknown as TransportSessionRuntime;
        opts?.onOutcome?.({ status: 'completed' });
      });

    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0)).toBe(false);
    // Runtime vanished before next tick.
    runtimeRef.current = undefined;
    // Still respects inherited 60s cooldown.
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 30_000)).toBe(false);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(7);
    // After cooldown, transitions continuation -> relaunch and rebuilds cleanly!
    expect(await recoverAgyStalledSession({ name: config.sessionKey, agentType: 'agy-sdk' }, t0 + 60_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(8);
  });

  it('passes unredacted recent tool calls (ring-buffer first, SQLite fallback) into watchdog handoffNote without logging raw paths to daemon.log', async () => {
    resetAgyWatchdogStateForTests();
    handoffSessionConversationMock.mockClear();
    getRecentToolCallEventsMock.mockReset();
    readByTypesPreferredMock.mockReset();
    const { default: logger } = await import('../../src/util/logger.js');
    const warnSpy = vi.spyOn(logger, 'warn');

    const secretPath = '/home/k/private-video/raw-capture-2027.mp4';
    const baseRec = {
      name: SESSION,
      projectName: 'agy-watchdog',
      role: 'brain',
      agentType: 'agy-sdk',
      runtimeType: 'transport',
      projectDir: '/tmp/agy-watchdog',
      state: 'running',
      restarts: 0,
      restartTimestamps: [],
      sessionInstanceId: 'inst-tools-1',
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const makeStalled = (gen: string) => ({
      sending: true,
      pendingCount: 0,
      getDiagnosticSnapshot: () => ({
        pendingCount: 0,
        sending: true,
        activityGeneration: gen,
        pendingVersion: 1,
        activeToolCount: 0,
        backgroundWorkCount: 0,
        lastActivityAgeMs: 13 * 60_000,
        lastProviderOutputAgeMs: 13 * 60_000,
        providerOutputSilenceMs: 13 * 60_000,
        streamTimeoutCount: 2,
        retryableErrorCount: 0,
      }),
    });

    sessionRecordsRef.set(SESSION, baseRec);
    handoffSessionConversationMock.mockImplementation(async (_r, _l, _t, opts) => {
      opts?.onOutcome?.({ status: 'completed' });
    });

    // 1. Ring buffer hit -> does not query SQLite fallback; raw path stays in handoffNote and NEVER in logger.warn.
    getRecentToolCallEventsMock.mockReturnValueOnce([
      { sessionId: SESSION, type: 'tool.call', epoch: 1, seq: 1, ts: 1, eventId: 'tc1', source: 'daemon', confidence: 'high', payload: { tool: 'read_file', input: { Path: secretPath, VideoOptions: { StartTime: 0, EndTime: 60000 } } } },
    ]);
    runtimeRef.current = makeStalled('gen-ring-1') as unknown as TransportSessionRuntime;
    warnSpy.mockClear();
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, 1_000_000)).toBe(true);
    expect(readByTypesPreferredMock).not.toHaveBeenCalled();
    const ringNote = String(handoffSessionConversationMock.mock.calls.at(-1)?.[3]?.handoffNote ?? '');
    expect(ringNote).toContain(secretPath);
    expect(ringNote).toContain('VideoOptions={"StartTime":0,"EndTime":60000}');
    for (const call of warnSpy.mock.calls) {
      expect(JSON.stringify(call)).not.toContain(secretPath);
      expect(JSON.stringify(call)).not.toContain('Recent tool calls immediately before the stall');
    }

    // 2. Empty ring buffer -> falls back to SQLite readByTypesPreferred.
    resetAgyWatchdogStateForTests();
    getRecentToolCallEventsMock.mockReturnValueOnce([]);
    readByTypesPreferredMock.mockResolvedValueOnce([
      { sessionId: SESSION, type: 'tool.call', epoch: 1, seq: 2, ts: 2, eventId: 'tc2', source: 'daemon', confidence: 'high', payload: { tool: 'run_command', input: { CommandLine: 'npm test -- --run' } } },
    ]);
    runtimeRef.current = makeStalled('gen-sqlite-1') as unknown as TransportSessionRuntime;
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, 2_000_000)).toBe(true);
    expect(readByTypesPreferredMock).toHaveBeenCalledWith(SESSION, ['tool.call'], { limit: 5 });
    const sqliteNote = String(handoffSessionConversationMock.mock.calls.at(-1)?.[3]?.handoffNote ?? '');
    expect(sqliteNote).toContain('run_command: CommandLine=npm test -- --run');

    // 3. Async SQLite wait-window races: stop, runtime replacement, or output resume abort cleanly without deducting budget or calling handoff.
    resetAgyWatchdogStateForTests();
    handoffSessionConversationMock.mockClear();
    const raceCases: Array<{
      label: string;
      gen: string;
      mutateDuringAwait: (runtime: any) => void;
    }> = [
      {
        label: 'stop',
        gen: 'gen-race-stop',
        mutateDuringAwait: () => { stopGenRef.value += 1; },
      },
      {
        label: 'runtime-replaced',
        gen: 'gen-race-rt',
        mutateDuringAwait: () => { runtimeRef.current = makeStalled('gen-race-rt-new') as unknown as TransportSessionRuntime; },
      },
      {
        label: 'output-resumed',
        gen: 'gen-race-resume',
        mutateDuringAwait: (rt) => { rt._silenceMs = 1_000; },
      },
      {
        label: 'generation-changed',
        gen: 'gen-race-gen',
        mutateDuringAwait: (rt) => { rt._gen = 'gen-race-gen-2'; },
      },
    ];
    for (const tc of raceCases) {
      const rt: any = {
        _silenceMs: 13 * 60_000,
        _gen: tc.gen,
        sending: true,
        pendingCount: 0,
        getDiagnosticSnapshot() {
          return {
            pendingCount: 0,
            sending: true,
            activityGeneration: this._gen,
            pendingVersion: 1,
            activeToolCount: 0,
            backgroundWorkCount: 0,
            lastActivityAgeMs: this._silenceMs,
            lastProviderOutputAgeMs: this._silenceMs,
            providerOutputSilenceMs: this._silenceMs,
          };
        },
      };
      runtimeRef.current = rt as TransportSessionRuntime;
      getRecentToolCallEventsMock.mockReturnValueOnce([]);
      readByTypesPreferredMock.mockImplementationOnce(async () => {
        await Promise.resolve();
        tc.mutateDuringAwait(rt);
        return [];
      });
      expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, 3_000_000), tc.label).toBe(false);
    }
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();

    // Budget was NOT deducted by the aborted async races — a genuinely stalled call still fires immediately.
    runtimeRef.current = makeStalled('gen-after-races') as unknown as TransportSessionRuntime;
    getRecentToolCallEventsMock.mockReturnValueOnce([]);
    readByTypesPreferredMock.mockResolvedValueOnce([]);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, 3_001_000)).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);

    // Partial timeline-emitter mock without getRecentToolCallEvents must not throw TypeError.
    const { timelineEmitter } = await import('../../src/daemon/timeline-emitter.js');
    const savedGetRecent = timelineEmitter.getRecentToolCallEvents;
    try {
      (timelineEmitter as any).getRecentToolCallEvents = undefined;
      resetAgyWatchdogStateForTests();
      handoffSessionConversationMock.mockClear();
      runtimeRef.current = makeStalled('gen-partial-emitter') as unknown as TransportSessionRuntime;
      readByTypesPreferredMock.mockResolvedValueOnce([]);
      expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, 3_002_000)).toBe(true);
      expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
    } finally {
      timelineEmitter.getRecentToolCallEvents = savedGetRecent;
    }
    warnSpy.mockRestore();
  });

  it('reconcileDurableTransportQueues drains 55 pruned sessions across sweeps (50 + 5 + 0) and preserves queued state for persisted pending entries without runtime', async () => {
    const { getTransportQueueStore } = await import('../../src/daemon/transport-queue-store.js');
    resetTransportQueueStoreForTests();
    timelineEmitMock.mockClear();

    const store = getTransportQueueStore();
    const oldTs = Date.now() - 25 * 60 * 60 * 1000;
    const db = (store as any).db;
    const allNames: string[] = [];
    for (let i = 0; i < 55; i += 1) {
      const name = `deck_prune_bcast_${String(i).padStart(2, '0')}_brain`;
      allNames.push(name);
      store.enqueue({ sessionName: name, clientMessageId: `old-${i}`, text: `old-${i}`, now: oldTs - 10 });
      db.prepare('UPDATE queue_entries SET status = ?, updated_at = ? WHERE session_name = ? AND client_message_id = ?')
        .run('failed', oldTs, name, `old-${i}`);
      sessionRecordsRef.set(name, { name, state: i === 0 ? 'running' : 'idle', runtimeType: 'transport' });
    }
    // Session 01 has a live persisted queued message while runtime is absent.
    store.enqueue({ sessionName: 'deck_prune_bcast_01_brain', clientMessageId: 'live-01', text: 'still queued', now: Date.now() });
    runtimeRef.current = undefined;

    await reconcileDurableTransportQueues();
    const sweep1 = timelineEmitMock.mock.calls.filter((c) => c[1] === 'session.state');
    expect(sweep1).toHaveLength(50);
    const s0 = sweep1.find((c) => c[0] === 'deck_prune_bcast_00_brain');
    expect(s0?.[2]).toMatchObject({ state: 'running', failedMessageEntries: [] });
    expect(typeof s0?.[2]?.pendingMessageVersion).toBe('number');
    const s1 = sweep1.find((c) => c[0] === 'deck_prune_bcast_01_brain');
    expect(s1?.[2]).toMatchObject({
      state: 'queued',
      failedMessageEntries: [],
      pendingMessageEntries: [expect.objectContaining({ clientMessageId: 'live-01' })],
    });
    const s2 = sweep1.find((c) => c[0] === 'deck_prune_bcast_02_brain');
    expect(s2?.[2]).toMatchObject({ state: 'idle', failedMessageEntries: [] });

    // Sweep 2 drains the remaining 5 sessions (55 unique total).
    timelineEmitMock.mockClear();
    await reconcileDurableTransportQueues();
    const sweep2 = timelineEmitMock.mock.calls.filter((c) => c[1] === 'session.state');
    expect(sweep2).toHaveLength(5);
    const emittedNames = new Set([...sweep1, ...sweep2].map((c) => c[0]));
    expect(emittedNames.size).toBe(55);
    for (const name of allNames) {
      expect(emittedNames.has(name)).toBe(true);
    }

    // Sweep 3 is a complete no-op.
    timelineEmitMock.mockClear();
    await reconcileDurableTransportQueues();
    expect(timelineEmitMock.mock.calls.filter((c) => c[1] === 'session.state')).toHaveLength(0);

    for (const name of allNames) sessionRecordsRef.delete(name);
    resetTransportQueueStoreForTests();
  });
});
