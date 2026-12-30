import { mkdtemp, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgyTranscriptBridge,
  getAgyTranscriptErrorText,
  isAgyStreamIdleTimeoutError,
  type AgyTranscriptRow,
} from '../../src/agent/agy-transcript-bridge.js';
import { AgyForegroundOwnership } from '../../src/agent/agy-foreground-ownership.js';
import { AgyAcpProvider } from '../../src/agent/providers/agy-acp.js';
import { KimiSdkProvider } from '../../src/agent/providers/kimi-sdk.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import {
  BACKGROUND_SUBAGENT_WAKE_MODES,
  PROVIDER_CANCEL_ORIGINS,
  PROVIDER_ERROR_CODES,
  type ProviderActiveWorkSnapshot,
  type ProviderCapabilities,
  type ProviderStatusUpdate,
  type SessionConfig,
  type ToolCallEvent,
  type TransportProvider,
} from '../../src/agent/transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import {
  AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES,
  AGENT_DELEGATION_NOTIFICATION_RESULTS,
} from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import { DAEMON_USER_NOTICE_CODE } from '../../shared/daemon-user-notices.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import logger from '../../src/util/logger.js';

const runtimeRef = vi.hoisted(() => ({ current: undefined as TransportSessionRuntime | undefined }));
const timelineEmitMock = vi.hoisted(() => vi.fn());
const sessionRecordsRef = vi.hoisted(() => new Map<string, any>());
const handoffSessionConversationMock = vi.hoisted(() => vi.fn());
const stopGenRef = vi.hoisted(() => ({ value: 0 }));
const resetTokenRef = vi.hoisted(() => ({ value: 1 }));

vi.mock('../../src/daemon/timeline-store.js', () => ({
  timelineStore: {
    readByTypesPreferred: vi.fn(),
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
  recoverAgyStalledSession,
  resetAgyWatchdogStateForTests,
} = await import('../../src/daemon/lifecycle.js');

const SESSION = 'deck_agy_stream_timeout_brain';

const SAMPLE_STREAM_TIMEOUT_ROW: AgyTranscriptRow = {
  step_index: 17107,
  source: 'SYSTEM',
  type: 'ERROR_MESSAGE',
  status: 'DONE',
  error: 'API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded',
  error_code: 4,
  created_at: '2026-12-30T05:24:41Z',
};

function makeAgyState(acpSessionId = 'native-conv-1') {
  return {
    routeId: 'route-1',
    acpSessionId,
    loaded: true,
    modeApplied: true,
    promptInFlight: true,
    replaying: false,
    cancelled: false,
    stoppedByCancel: false,
    turnGeneration: 1,
    settledGeneration: 0,
    activePromptGenerations: new Set<number>([1]),
    activePromptAdmissions: new Set<string>(),
    currentMessageId: null,
    currentText: '',
    toolCalls: new Map(),
    emittedToolSignatures: new Map<string, string>(),
    lastStatusSignature: null,
    lastActivityAt: 1_000,
    agyReactive: false,
    agyReactiveLastActivityAt: 1_000,
    agyNativeToolOrder: [] as Array<{ name: string; input?: unknown; step: number; index: number; acpSettled?: boolean }>,
    agySettledAcpToolCallIds: new Set<string>(),
    agyUnmatchedAcpSettlements: [],
    agyBridges: new Map<string, { close: ReturnType<typeof vi.fn> }>(),
    agyForeground: new AgyForegroundOwnership(),
  };
}

function makeMockProvider(providerId = 'agy-sdk') {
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

  let activeToolCount = 0;
  let activeBackgroundCount = 0;
  let backgroundProgressAt: number | undefined;
  let streamTimeoutCount: number | undefined;
  let lastStreamTimeoutAt: number | undefined;
  let pendingAskQuestion = false;
  let includeSnapshotFields = true;
  let turnActive = false;

  const provider: TransportProvider = {
    id: providerId,
    connectionMode: 'local-sdk',
    sessionOwnership: 'provider',
    capabilities,
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    createSession: vi.fn(async () => 'agy-sess-1'),
    endSession: vi.fn(async () => {}),
    send: vi.fn(async () => { turnActive = true; }),
    cancel: vi.fn(async () => {
      turnActive = false;
      for (const cb of errorCbs) cb('agy-sess-1', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'cancelled', recoverable: true });
    }),
    notifyActiveDelegation: vi.fn(async () => AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED),
    getActiveWorkSnapshot: (): ProviderActiveWorkSnapshot => ({
      status: 'current',
      activeWorkCount: (turnActive ? 1 : 0) + activeBackgroundCount,
      activeToolCount,
      ...(includeSnapshotFields && activeBackgroundCount > 0 ? {
        backgroundWorkCount: activeBackgroundCount,
        ...(backgroundProgressAt !== undefined ? { lastBackgroundProgressAt: backgroundProgressAt } : {}),
      } : {}),
      ...(includeSnapshotFields && streamTimeoutCount !== undefined ? {
        streamTimeoutCount,
        ...(lastStreamTimeoutAt !== undefined ? { lastStreamTimeoutAt } : {}),
      } : {}),
      busyReasons: turnActive ? ['provider_wait'] : [],
    }),
    onDelta: (cb) => { deltaCbs.add(cb); return () => deltaCbs.delete(cb); },
    onComplete: (cb) => { completeCbs.add(cb); return () => completeCbs.delete(cb); },
    onError: (cb) => { errorCbs.add(cb); return () => errorCbs.delete(cb); },
    onStatus: (cb) => { statusCbs.add(cb); return () => statusCbs.delete(cb); },
    onToolCall: (cb) => { toolCbs.add(cb); return () => toolCbs.delete(cb); },
  };

  return {
    provider,
    hasPendingAskQuestion: () => pendingAskQuestion,
    setPendingAskQuestion: (val: boolean) => { pendingAskQuestion = val; },
    setActiveToolCount: (n: number) => { activeToolCount = n; },
    setBackground: (count: number, progressAt?: number) => {
      activeBackgroundCount = count;
      backgroundProgressAt = progressAt;
    },
    setStreamTimeout: (count: number | undefined, at: number | undefined) => {
      streamTimeoutCount = count;
      lastStreamTimeoutAt = at;
    },
    setIncludeSnapshotFields: (val: boolean) => { includeSnapshotFields = val; },
    emitDelta: (sid: string, text: string) => {
      for (const cb of deltaCbs) {
        cb(sid, { messageId: 'm1', type: 'text', delta: text, role: 'assistant' });
      }
    },
    emitStatus: (sid: string, status: ProviderStatusUpdate) => {
      for (const cb of statusCbs) cb(sid, status);
    },
  };
}

describe('AGY ERROR_MESSAGE parsing helpers & transcript bridge', () => {
  it('extracts error text and matches only stream idle timeout / context deadline exceeded', () => {
    expect(getAgyTranscriptErrorText(SAMPLE_STREAM_TIMEOUT_ROW)).toBe(SAMPLE_STREAM_TIMEOUT_ROW.error);
    expect(getAgyTranscriptErrorText({ step_index: 2, type: 'ERROR_MESSAGE', status: 'DONE', content: '  fallback error  ' }))
      .toBe('fallback error');
    expect(getAgyTranscriptErrorText({ step_index: 3, type: 'ERROR_MESSAGE', status: 'DONE' })).toBeUndefined();

    expect(isAgyStreamIdleTimeoutError(SAMPLE_STREAM_TIMEOUT_ROW.error)).toBe(true);
    expect(isAgyStreamIdleTimeoutError('Context Deadline Exceeded')).toBe(true);
    expect(isAgyStreamIdleTimeoutError('API error: read tcp: connection reset by peer')).toBe(false);
    expect(isAgyStreamIdleTimeoutError('unexpected EOF')).toBe(false);
    expect(isAgyStreamIdleTimeoutError('Malformed function call')).toBe(false);
    expect(isAgyStreamIdleTimeoutError(undefined)).toBe(false);
  });

  it('ignores historical ERROR_MESSAGE on baseline replay and emits live ERROR_MESSAGE rows with status DONE', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agy-error-bridge-'));
    const file = path.join(dir, 'transcript_full.jsonl');
    const seen: AgyTranscriptRow[] = [];
    const oldRow: AgyTranscriptRow = { ...SAMPLE_STREAM_TIMEOUT_ROW, step_index: 10 };
    await writeFile(file, `${JSON.stringify(oldRow)}\n`, 'utf8');

    const bridge = new AgyTranscriptBridge(file, (row) => seen.push(row));
    try {
      await bridge.start();
      expect(seen).toEqual([]);

      await appendFile(file, `${JSON.stringify({ ...SAMPLE_STREAM_TIMEOUT_ROW, step_index: 11 })}\n`, 'utf8');
      await bridge.flush();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        step_index: 11,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: SAMPLE_STREAM_TIMEOUT_ROW.error,
        error_code: 4,
        created_at: SAMPLE_STREAM_TIMEOUT_ROW.created_at,
      });
    } finally {
      bridge.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('AgyForegroundOwnership ERROR_MESSAGE tracking', () => {
  it('records live ERROR_MESSAGE without clearing interactiveAnchor and clears terminalError on subsequent PLANNER_RESPONSE', () => {
    const owner = new AgyForegroundOwnership();
    owner.beginTurn();

    owner.register(1, 'hello');
    expect(owner.observe({
      step_index: 100,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      status: 'DONE',
      content: '<USER_REQUEST>\nhello\n</USER_REQUEST>',
    })).toBe(false);

    // Interactive ask_question anchor before ERROR_MESSAGE stays intact.
    owner.observe({
      step_index: 101,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'ask_question', args: { questions: [] } }],
    });

    // Live ERROR_MESSAGE records terminalError on bound prompt.
    owner.observe({
      step_index: 102,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: SAMPLE_STREAM_TIMEOUT_ROW.error,
      error_code: 4,
    });
    expect(owner.getTerminalError(1)?.error).toBe(SAMPLE_STREAM_TIMEOUT_ROW.error);

    // Retry succeeds with a subsequent PLANNER_RESPONSE -> clears terminalError.
    expect(owner.observe({
      step_index: 103,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'recovered answer',
    })).toBe(true);
    expect(owner.getTerminalError(1)).toBeUndefined();
    expect(owner.settle(1)?.content).toBe('recovered answer');

    // Unbound interactiveAnchor stays intact across ERROR_MESSAGE.
    const unboundOwner = new AgyForegroundOwnership();
    unboundOwner.observe({
      step_index: 201,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'ask_question', args: { questions: [] } }],
    });
    expect((unboundOwner as any).interactiveAnchor).toBe(201);
    unboundOwner.observe({
      step_index: 202,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: SAMPLE_STREAM_TIMEOUT_ROW.error,
      error_code: 4,
    });
    expect((unboundOwner as any).interactiveAnchor).toBe(201);
  });

  it('keeps unowned ERROR_MESSAGE for settleOwnedAcpPrompt fallback and clears it when later PLANNER_RESPONSE arrives', () => {
    const owner = new AgyForegroundOwnership();
    owner.beginTurn();
    owner.register(1, 'hello');

    owner.observe({
      step_index: 50,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: 'API error (attempt 1): connection reset by peer',
      error_code: 14,
    });
    expect(owner.getTerminalError(1)?.error).toBe('API error (attempt 1): connection reset by peer');

    owner.observe({
      step_index: 51,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'retry ok',
    });
    expect(owner.getTerminalError(1)).toBeUndefined();
  });

  it('surfaces ERROR_MESSAGE.error via AgyAcpProvider fallback when turn ends without PLANNER_RESPONSE', async () => {
    const provider = new AgyAcpProvider('agy');
    const state = makeAgyState();
    const owner = state.agyForeground;
    owner.beginTurn();
    owner.register(1, 'hello');
    owner.observe({
      step_index: 20,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: SAMPLE_STREAM_TIMEOUT_ROW.error,
    });

    const terminalError = owner.getTerminalError(1);
    expect(owner.settle(1)).toBeUndefined();
    const fallbackMessage = terminalError?.content?.trim()
      || terminalError?.error?.trim()
      || undefined;
    expect(fallbackMessage).toBe(SAMPLE_STREAM_TIMEOUT_ROW.error);
    const classified = (provider as any).classifyAgyUnattributedFailure(fallbackMessage, {
      surfaceErrorText: Boolean(terminalError?.type === 'ERROR_MESSAGE' && terminalError.error?.trim()),
    });
    expect(classified.message).toContain('stream idle timeout');
  });
});

describe('AgyAcpProvider ERROR_MESSAGE handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T06:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not refresh lastActivityAt on stream timeout, emits retrying status, preserves ask_question, and clears on progress/self-heal', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const provider = new AgyAcpProvider('agy');
    const statuses: ProviderStatusUpdate[] = [];
    provider.onStatus((_sid, s) => statuses.push(s));

    const state = makeAgyState();
    state.lastActivityAt = 123_456;
    state.agyReactiveLastActivityAt = 123_456;
    state.agyPendingNativeQuestion = { stepIndex: 17105 };
    state.agyNativeToolOrder = [
      { name: 'run_command', input: { CommandLine: 'sleep 1' }, step: 17104, index: 0 },
      { name: 'ask_question', input: { questions: [] }, step: 17105, index: 0 },
    ];
    (provider as any).sessions.set(state.routeId, state);

    const beforeMs = Date.now();
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, SAMPLE_STREAM_TIMEOUT_ROW);

    // Must NOT refresh activity timestamps.
    expect(state.lastActivityAt).toBe(123_456);
    expect(state.agyReactiveLastActivityAt).toBe(123_456);

    // Tracks timeout metadata & emits transient retrying status.
    expect(state.agyStreamTimeoutCount).toBe(1);
    expect(state.agyStreamTimeoutAt).toBe(beforeMs);
    expect(statuses).toContainEqual({ status: 'thinking', label: 'Stream timeout — retrying...' });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        stepIndex: 17107,
        errorKind: 'stream_idle_timeout',
        errorCode: 4,
        streamTimeoutCount: 1,
        streamTimeoutAt: beforeMs,
      }),
      'AGY transcript reported stream idle timeout',
    );
    const loggedMeta = warnSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(loggedMeta.error).toBeUndefined();
    expect(String(loggedMeta.errorSummary)).toContain('stream idle timeout');

    // Clears stale non-interactive tool order while preserving pending interactive ask_question.
    expect(state.agyPendingNativeQuestion).toEqual({ stepIndex: 17105 });
    expect(state.agyNativeToolOrder).toEqual([
      { name: 'ask_question', input: { questions: [] }, step: 17105, index: 0 },
    ]);

    // Exposed via getActiveWorkSnapshot & getSessionDiagnostics.
    expect(provider.getActiveWorkSnapshot(state.routeId)).toMatchObject({
      lastStreamTimeoutAt: beforeMs,
      streamTimeoutCount: 1,
    });
    expect(provider.getSessionDiagnostics(state.routeId)).toMatchObject({
      lastStreamTimeoutAt: beforeMs,
      streamTimeoutCount: 1,
    });

    // Self-heal 4s later via PLANNER_RESPONSE DONE clears timeout state immediately.
    vi.advanceTimersByTime(4_000);
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
      step_index: 17108,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'All good after retry',
    });
    expect(state.agyStreamTimeoutCount).toBeUndefined();
    expect(state.agyStreamTimeoutAt).toBeUndefined();
    expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBeUndefined();
    expect(provider.getActiveWorkSnapshot(state.routeId)?.lastStreamTimeoutAt).toBeUndefined();
    expect(provider.getSessionDiagnostics(state.routeId)?.streamTimeoutCount).toBeUndefined();
  });

  it('clears stream timeout state on agent_message_chunk, tool_call, tool_call_update, and terminal lifecycle hooks', () => {
    const provider = new AgyAcpProvider('agy');
    const state = makeAgyState();
    (provider as any).sessions.set(state.routeId, state);

    const triggerTimeout = (step: number) => {
      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
        ...SAMPLE_STREAM_TIMEOUT_ROW,
        step_index: step,
      });
      expect(state.agyStreamTimeoutCount).toBeGreaterThan(0);
    };

    // agent_message_chunk
    triggerTimeout(10);
    (provider as any).handleAgentChunk(state.routeId, state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hi' },
    });
    expect(state.agyStreamTimeoutCount).toBeUndefined();

    // tool_call
    triggerTimeout(11);
    (provider as any).handleToolCall(state.routeId, state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'read_file',
      status: 'in_progress',
    });
    expect(state.agyStreamTimeoutCount).toBeUndefined();

    // tool_call_update
    triggerTimeout(12);
    (provider as any).handleToolCallUpdate(state.routeId, state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-1',
      status: 'completed',
    });
    expect(state.agyStreamTimeoutCount).toBeUndefined();

    // settleTurn
    triggerTimeout(13);
    (provider as any).settleTurn(state.routeId, state, 1, 'end_turn');
    expect(state.agyStreamTimeoutCount).toBeUndefined();

    // failTurn
    state.promptInFlight = true;
    state.activePromptGenerations = new Set([2]);
    state.turnGeneration = 2;
    triggerTimeout(14);
    (provider as any).failTurn(state.routeId, state, 2, new Error('boom'));
    expect(state.agyStreamTimeoutCount).toBeUndefined();

    // cancel
    state.promptInFlight = true;
    state.activePromptGenerations = new Set([3]);
    state.turnGeneration = 3;
    triggerTimeout(15);
    void provider.cancel(state.routeId);
    expect(state.agyStreamTimeoutCount).toBeUndefined();
  });

  it('ignores non-timeout ERROR_MESSAGE for stream-timeout recovery and does not close child subagent bridge', () => {
    const provider = new AgyAcpProvider('agy');
    const state = makeAgyState();
    const childClose = vi.fn();
    state.agyBridges.set('child-conv-9', { close: childClose });
    state.lastActivityAt = 55_000;
    (provider as any).sessions.set(state.routeId, state);

    // Child subagent ERROR_MESSAGE must not close bridge.
    (provider as any).handleAgyTranscriptRow(state.routeId, state, 'child-conv-9', {
      step_index: 5,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: 'API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded',
    });
    expect(childClose).not.toHaveBeenCalled();
    expect(state.agyStreamTimeoutCount).toBeUndefined();

    // Non-stream-timeout parent ERROR_MESSAGE does not trigger timeout metadata or refresh activity.
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
      step_index: 6,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: 'API error (attempt 1): read tcp: connection reset by peer',
    });
    expect(state.lastActivityAt).toBe(55_000);
    expect(state.agyStreamTimeoutCount).toBeUndefined();

    // Duplicate step_index is ignored without refreshing activity.
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
      step_index: 6,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: SAMPLE_STREAM_TIMEOUT_ROW.error,
    });
    expect(state.lastActivityAt).toBe(55_000);
    expect(state.agyStreamTimeoutCount).toBeUndefined();

    // Non-AGY KimiSdkProvider omits timeout fields.
    const kimi = new KimiSdkProvider();
    (kimi as any).sessions.set('kimi-1', { ...makeAgyState('kimi-sess'), agyStreamTimeoutCount: 2, agyStreamTimeoutAt: 100 });
    const kimiSnap = kimi.getActiveWorkSnapshot('kimi-1');
    expect(kimiSnap?.streamTimeoutCount).toBeUndefined();
    expect(kimiSnap?.lastStreamTimeoutAt).toBeUndefined();
  });

  it('emits only fixed allowlisted error summaries and validated ISO createdAt in both warn and debug ERROR_MESSAGE logs', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
    const provider = new AgyAcpProvider('agy');
    const state = makeAgyState();
    (provider as any).sessions.set(state.routeId, state);

    const longTail = 'x'.repeat(800);
    const secretTimeout = `API error: stream idle timeout context deadline exceeded authorization=auth-val-secret-000 api_key=sk-test-secret-123456 token=tok-xyz-789 Authorization: Bearer secret-bearer-999 ${longTail}`;
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
      step_index: 30,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: secretTimeout,
      error_code: 4.5 as unknown as number,
      created_at: 'sk-short-secret-in-created-at',
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const warnMeta = warnSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(warnMeta.error).toBeUndefined();
    expect(warnMeta.errorKind).toBe('stream_idle_timeout');
    expect(warnMeta.errorCode).toBeUndefined();
    expect(warnMeta.createdAt).toBeUndefined();
    expect(warnMeta.errorSummary).toBe('stream idle timeout (context deadline exceeded)');

    const secretRetryable = `API error: connection reset by peer proxy_authorization=proxy-auth-secret-333 api_key=sk-retry-secret-111 password=pw-secret-222 ${longTail}`;
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
      step_index: 31,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: secretRetryable,
      error_code: 14,
      created_at: 'secret-token-under-64-chars',
    });
    expect(debugSpy).toHaveBeenCalledTimes(1);
    const debugMeta = debugSpy.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(debugMeta.error).toBeUndefined();
    expect(debugMeta.errorKind).toBe('retryable_error');
    expect(debugMeta.errorCode).toBe(14);
    expect(debugMeta.createdAt).toBeUndefined();
    expect(debugMeta.errorSummary).toBe('connection reset by peer');

    // Valid ISO timestamp is preserved; impossible calendar ISO timestamp is omitted.
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
      step_index: 32,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: 'custom upstream detail sk-never-logged',
      error_code: 13,
      created_at: '2026-12-30T06:00:00Z',
    });
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
      step_index: 33,
      type: 'ERROR_MESSAGE',
      status: 'DONE',
      error: 'unexpected EOF',
      created_at: '2026-99-99T99:99:99Z',
    });
    const validMeta = debugSpy.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(validMeta.createdAt).toBe('2026-12-30T06:00:00Z');
    expect(validMeta.errorSummary).toBe('retryable error');
    const invalidDateMeta = debugSpy.mock.calls[2]?.[0] as Record<string, unknown>;
    expect(invalidDateMeta.createdAt).toBeUndefined();
    expect(invalidDateMeta.errorSummary).toBe('unexpected EOF');
  });

  it('clears stream timeout in handleSessionUpdate authoritative native branch on live parent text without emitting duplicate deltas', () => {
    const provider = new AgyAcpProvider('agy');
    const state = makeAgyState();
    state.agyForeground.authoritative = true;
    const deltas: MessageDelta[] = [];
    const statuses: ProviderStatusUpdate[] = [];
    provider.onDelta((_sid, d) => deltas.push(d));
    provider.onStatus((_sid, s) => statuses.push(s));
    (provider as any).sessions.set(state.routeId, state);
    (provider as any).acpToRoute.set(state.acpSessionId, state.routeId);

    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, SAMPLE_STREAM_TIMEOUT_ROW);
    expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBe(1);

    // Replay mode must NOT clear active timeout.
    state.replaying = true;
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed text' } },
    });
    expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBe(1);
    state.replaying = false;

    // Whitespace-only or subagent tag prefix must NOT clear active timeout.
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '   ' } },
    });
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '<subagent_notification>{"id":"sub-1"' } },
    });
    expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBe(1);

    // Cancelled turn must NOT clear via suppressed text branch.
    state.cancelled = true;
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late text' } },
    });
    expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBe(1);
    state.cancelled = false;

    // Active live parent text clears timeout and retrying status while keeping native transcript as text authority.
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered reply' } },
    });
    expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBeUndefined();
    expect(provider.getActiveWorkSnapshot(state.routeId)?.lastStreamTimeoutAt).toBeUndefined();
    expect(state.agySuppressedAcpText).toContain('recovered reply');
    expect(deltas).toHaveLength(0);
    expect(statuses[statuses.length - 1]).toEqual({ status: null, label: null });
  });

  it('surfaces ERROR_MESSAGE via real settleOwnedAcpPrompt in both default ACP and authoritative modes without breaking successful retries, steering, or cancel', async () => {
    // 1) Default ACP mode (authoritative = false): no output + ERROR_MESSAGE -> throws classified error, no blank completion.
    {
      const provider = new AgyAcpProvider('agy');
      const completions: AgentMessage[] = [];
      provider.onComplete((_sid, m) => completions.push(m));
      const state = makeAgyState();
      state.agyForeground.authoritative = false;
      state.agyForeground.beginTurn();
      state.agyForeground.register(1, 'hello');
      (provider as any).connection = {};
      (state as any).isolatedTransport = { connection: {} };
      (provider as any).sessions.set(state.routeId, state);

      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
        step_index: 40,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: 'API error (attempt 1): connection reset by peer',
        error_code: 14,
      });

      await expect(
        (provider as any).settleOwnedAcpPrompt(state.routeId, state, 1, { stopReason: 'end_turn' }),
      ).rejects.toMatchObject({ message: expect.stringContaining('connection reset by peer') });
      expect(completions).toHaveLength(0);
    }

    // 2) Default ACP mode with successful ACP text output -> settles normally even if earlier ERROR_MESSAGE existed.
    {
      const provider = new AgyAcpProvider('agy');
      const completions: AgentMessage[] = [];
      provider.onComplete((_sid, m) => completions.push(m));
      const state = makeAgyState();
      state.agyForeground.authoritative = false;
      state.agyForeground.beginTurn();
      state.agyForeground.register(1, 'hello');
      state.currentText = 'recovered via ACP';
      (provider as any).connection = {};
      (state as any).isolatedTransport = { connection: {} };
      (provider as any).sessions.set(state.routeId, state);

      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
        step_index: 41,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: 'API error (attempt 1): connection reset by peer',
      });

      await (provider as any).settleOwnedAcpPrompt(state.routeId, state, 1, { stopReason: 'end_turn' });
      expect(completions).toHaveLength(1);
      expect(completions[0]?.content).toBe('recovered via ACP');
    }

    // 3) Default ACP mode with concurrent steering (size=2) or cancelled -> does NOT throw early ERROR_MESSAGE.
    {
      const provider = new AgyAcpProvider('agy');
      const state = makeAgyState();
      state.agyForeground.authoritative = false;
      state.agyForeground.beginTurn();
      state.agyForeground.register(1, 'hello');
      state.activePromptGenerations = new Set([1, 2]);
      (provider as any).connection = {};
      (state as any).isolatedTransport = { connection: {} };
      (provider as any).sessions.set(state.routeId, state);

      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
        step_index: 42,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: 'API error (attempt 1): connection reset by peer',
      });
      await expect(
        (provider as any).settleOwnedAcpPrompt(state.routeId, state, 1, { stopReason: 'end_turn' }),
      ).resolves.toBeUndefined();

      state.activePromptGenerations = new Set([2]);
      await expect(
        (provider as any).settleOwnedAcpPrompt(state.routeId, state, 2, { stopReason: 'cancelled' }),
      ).resolves.toBeUndefined();
    }

    // 4) Authoritative mode: no output + ERROR_MESSAGE -> throws classified error; later PLANNER_RESPONSE -> settles normally.
    {
      const provider = new AgyAcpProvider('agy');
      const completions: AgentMessage[] = [];
      provider.onComplete((_sid, m) => completions.push(m));
      const state = makeAgyState();
      state.agyForeground.authoritative = true;
      state.agyForeground.beginTurn();
      state.agyForeground.register(1, 'hello');
      (provider as any).connection = {};
      (state as any).isolatedTransport = { connection: {} };
      (provider as any).sessions.set(state.routeId, state);

      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
        step_index: 50,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: SAMPLE_STREAM_TIMEOUT_ROW.error,
        error_code: 4,
      });
      await expect(
        (provider as any).settleOwnedAcpPrompt(state.routeId, state, 1, { stopReason: 'end_turn' }),
      ).rejects.toMatchObject({ message: expect.stringContaining('stream idle timeout') });
      expect(completions).toHaveLength(0);
    }

    // 5) Authoritative mode: ERROR_MESSAGE followed by PLANNER_RESPONSE -> settles normally with recovered text.
    {
      const provider = new AgyAcpProvider('agy');
      const completions: AgentMessage[] = [];
      provider.onComplete((_sid, m) => completions.push(m));
      const state = makeAgyState();
      state.agyForeground.authoritative = true;
      state.agyForeground.beginTurn();
      state.agyForeground.register(1, 'hello');
      (provider as any).connection = {};
      (state as any).isolatedTransport = { connection: {} };
      (provider as any).sessions.set(state.routeId, state);

      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
        step_index: 60,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        content: '<USER_REQUEST>\nhello\n</USER_REQUEST>',
      });
      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
        step_index: 61,
        type: 'ERROR_MESSAGE',
        status: 'DONE',
        error: SAMPLE_STREAM_TIMEOUT_ROW.error,
        error_code: 4,
      });
      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, {
        step_index: 62,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'recovered native output',
      });
      await (provider as any).settleOwnedAcpPrompt(state.routeId, state, 1, { stopReason: 'end_turn' });
      expect(completions).toHaveLength(1);
      expect(completions[0]?.content).toBe('recovered native output');
    }
  });
});

describe('recoverAgyStalledSession stream timeout fast recovery', () => {
  const originalGraceEnv = process.env.IMCODES_AGY_STREAM_TIMEOUT_RETRY_GRACE_MS;
  let fakeNowMs = new Date('2026-12-30T06:00:00Z').getTime();
  let nowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fakeNowMs = new Date('2026-12-30T06:00:00Z').getTime();
    nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNowMs);
    resetTransportQueueStoreForTests();
    resetAgyWatchdogStateForTests();
    sessionRecordsRef.clear();
    timelineEmitMock.mockReset();
    handoffSessionConversationMock.mockReset();
    stopGenRef.value = 0;
    resetTokenRef.value = 1;
    delete process.env.IMCODES_AGY_STREAM_TIMEOUT_RETRY_GRACE_MS;
    sessionRecordsRef.set(SESSION, { name: SESSION, agentType: 'agy-sdk', projectDir: '/tmp/proj', state: 'running', sessionInstanceId: 'inst-1', createdAt: 1 });
  });

  afterEach(async () => {
    runtimeRef.current = undefined;
    await activeRuntime?.kill().catch(() => {});
    activeRuntime = undefined;
    resetAgyWatchdogStateForTests();
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    if (originalGraceEnv === undefined) delete process.env.IMCODES_AGY_STREAM_TIMEOUT_RETRY_GRACE_MS;
    else process.env.IMCODES_AGY_STREAM_TIMEOUT_RETRY_GRACE_MS = originalGraceEnv;
    vi.restoreAllMocks();
  });

  const advanceMs = (ms: number) => {
    fakeNowMs += ms;
  };
  const flushDispatch = () => new Promise<void>((resolve) => setTimeout(resolve, 15));

  let activeRuntime: TransportSessionRuntime | undefined;

  async function createStartedRuntime(mock: ReturnType<typeof makeMockProvider>) {
    const config: SessionConfig = { sessionKey: SESSION };
    const runtime = new TransportSessionRuntime(mock.provider, SESSION);
    activeRuntime = runtime;
    // Stub ask-question helper to match runtime contract when provider supports it.
    (runtime as any).hasPendingAskQuestion = () => mock.hasPendingAskQuestion();
    await runtime.initialize(config);
    expect(runtime.send('start working', 'cmd-base')).toBe('sent');
    for (let i = 0; i < 40 && (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length < 1; i += 1) {
      await flushDispatch();
    }
    expect(mock.provider.send).toHaveBeenCalledTimes(1);
    runtimeRef.current = runtime;
    return runtime;
  }

  it('propagates stream timeout fields in diagnostic snapshot and omits them when absent/non-AGY', async () => {
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);

    expect(runtime.getDiagnosticSnapshot().streamTimeoutCount).toBeUndefined();
    expect(runtime.getDiagnosticSnapshot().lastStreamTimeoutAt).toBeUndefined();

    const timeoutAt = Date.now();
    mock.setStreamTimeout(1, timeoutAt);
    expect(runtime.getDiagnosticSnapshot()).toMatchObject({
      streamTimeoutCount: 1,
      lastStreamTimeoutAt: timeoutAt,
    });

    // Older/partial snapshots omit both fields without breaking behavior.
    mock.setIncludeSnapshotFields(false);
    expect(runtime.getDiagnosticSnapshot().streamTimeoutCount).toBeUndefined();
    expect(runtime.getDiagnosticSnapshot().lastStreamTimeoutAt).toBeUndefined();
  });

  it('recovers count=1 after 60s grace (not 30s), honours env override, and ignores status heartbeats', async () => {
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);
    const timeoutAt = Date.now();
    mock.setStreamTimeout(1, timeoutAt);

    // At 30s: still inside 60s retry grace.
    advanceMs(30_000);
    // Emit retrying status — must NOT refresh lastProviderOutputAt.
    mock.emitStatus('agy-sess-1', { status: 'thinking', label: 'Stream timeout — retrying...' });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();

    // At 60s: triggers fast handoff bypassing 12m wait.
    advanceMs(30_000);
    handoffSessionConversationMock.mockResolvedValueOnce(undefined);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
    expect(handoffSessionConversationMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: SESSION }),
      undefined,
      undefined,
      expect.objectContaining({
        forceAutoContinue: true,
        preservePendingMessages: true,
        cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
      }),
    );

    // Verify env override.
    expect(runtime.getDiagnosticSnapshot().streamTimeoutCount).toBe(1);
    resetAgyWatchdogStateForTests();
    process.env.IMCODES_AGY_STREAM_TIMEOUT_RETRY_GRACE_MS = '15000';
    const freshAt = Date.now();
    mock.setStreamTimeout(1, freshAt);
    advanceMs(10_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    advanceMs(5_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
  });

  it('recovers count>=2 immediately and preserves unacked steering replay order without duplicate bubbles', async () => {
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);

    // Enqueue two active-turn steering messages while turn is in flight.
    expect(runtime.send('steer-1', 'steer-msg-1', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    expect(runtime.send('steer-2', 'steer-msg-2', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    for (let i = 0; i < 40 && (mock.provider.notifyActiveDelegation as ReturnType<typeof vi.fn>).mock.calls.length < 2; i += 1) {
      await flushDispatch();
    }
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(2);
    const beforeDiag = runtime.getDiagnosticSnapshot();
    expect(beforeDiag.unacknowledgedActiveAppendCount).toBe(2);

    // Two consecutive stream timeouts trigger immediately (< 60s).
    mock.setStreamTimeout(2, Date.now());
    handoffSessionConversationMock.mockImplementationOnce(async (_rec, _link, _arg, opts) => {
      opts?.onOutcome?.({ status: 'completed' });
    });

    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
    expect(handoffSessionConversationMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: SESSION }),
      undefined,
      undefined,
      expect.objectContaining({
        forceAutoContinue: true,
        preservePendingMessages: true,
        cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      }),
    );

    // Verify incognito fallback cancels with STALE_WATCHDOG and replays unacked steering in order with zero duplicate bubbles.
    resetAgyWatchdogStateForTests();
    sessionRecordsRef.set(SESSION, { name: SESSION, agentType: 'agy-sdk', projectDir: '/tmp/proj', state: 'running', sessionInstanceId: 'inst-1', createdAt: 1, incognito: true });
    const drainedTimelineEntries: unknown[] = [];
    const drainedMetaIds: string[] = [];
    runtime.onDrain = (entries, _merged, _count, meta) => {
      drainedTimelineEntries.push(...entries);
      for (const item of meta.entries) drainedMetaIds.push(item.clientMessageId);
    };
    mock.setStreamTimeout(2, Date.now());
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(mock.provider.cancel).toHaveBeenCalledWith('agy-sess-1', {
      origin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
    });
    for (let i = 0; i < 40 && (mock.provider.send as ReturnType<typeof vi.fn>).mock.calls.length < 2; i += 1) {
      await flushDispatch();
    }
    expect(mock.provider.send).toHaveBeenLastCalledWith('agy-sess-1', expect.objectContaining({
      userMessage: 'steer-1\n\nsteer-2',
    }));
    expect(drainedMetaIds).toEqual(['steer-msg-1', 'steer-msg-2']);
    expect(drainedTimelineEntries).toHaveLength(0);
    const userMessageCalls = timelineEmitMock.mock.calls.filter(
      ([session, type]) => session === SESSION && type === 'user.message',
    );
    expect(userMessageCalls).toEqual([]);
  });

  it('bypasses stale tool/background entries below 20m ceiling, but protects live newer background progress, resumed output, and ask_question', async () => {
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);

    const t0 = Date.now();
    // Stale tool & stale background progress BEFORE streamTimeoutAt -> MUST still recover fast.
    mock.setActiveToolCount(1);
    mock.setBackground(1, t0 - 5_000);
    mock.setStreamTimeout(2, t0);
    // Live ask_question blocks recovery.
    mock.setPendingAskQuestion(true);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    mock.setPendingAskQuestion(false);

    // Live background progress strictly NEWER than streamTimeoutAt blocks recovery.
    mock.setBackground(1, t0 + 1_000);
    advanceMs(2_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);

    // Provider output strictly NEWER than streamTimeoutAt blocks recovery.
    mock.setBackground(0);
    mock.emitDelta('agy-sess-1', 'resumed output');
    expect(runtime.getDiagnosticSnapshot().lastProviderOutputAt).toBeGreaterThan(t0);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);

    // Fresh timeout with stale tool + stale background (older than timeout) recovers immediately.
    const t2 = Date.now() + 1_000;
    fakeNowMs = t2;
    nowSpy.mockImplementation(() => fakeNowMs);
    mock.setActiveToolCount(1);
    mock.setBackground(1, t2 - 5_000);
    mock.setStreamTimeout(2, t2);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
  });

  it('does not trigger handoff after authoritative handleSessionUpdate clears stream timeout inside grace window', async () => {
    const provider = new AgyAcpProvider('agy');
    const state = makeAgyState('native-auth-1');
    state.agyForeground.authoritative = true;
    (provider as any).sessions.set(state.routeId, state);
    (provider as any).acpToRoute.set(state.acpSessionId, state.routeId);
    const config: SessionConfig = { sessionKey: SESSION };
    const runtime = new TransportSessionRuntime(provider as unknown as TransportProvider, SESSION);
    activeRuntime = runtime;
    vi.spyOn(provider, 'connect').mockResolvedValue(undefined);
    vi.spyOn(provider, 'createSession').mockImplementation(async () => state.acpSessionId);
    vi.spyOn(provider, 'endSession').mockResolvedValue(undefined);
    vi.spyOn(provider, 'send').mockImplementation(async () => {
      state.promptInFlight = true;
      (provider as any).sessions.set(state.acpSessionId, state);
    });
    vi.spyOn(provider, 'cancel').mockResolvedValue(undefined);
    // Point runtime's providerSessionId at routeId so getActiveWorkSnapshot hits `state`.
    await runtime.initialize(config);
    (runtime as any)._providerSessionId = state.routeId;
    (runtime as any)._activeTurn = true;
    (runtime as any)._sending = true;
    (runtime as any)._activeDispatchStartedAt = Date.now();
    (runtime as any)._lastProviderOutputAt = Date.now() - 1_000;
    runtimeRef.current = runtime;

    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, SAMPLE_STREAM_TIMEOUT_ROW);
    expect(runtime.getDiagnosticSnapshot(Date.now()).streamTimeoutCount).toBe(1);

    // Real ACP update arrives 20s later inside authoritative native branch (emits no delta to runtime).
    advanceMs(20_000);
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'native turn resumed' } },
    });
    expect(runtime.getDiagnosticSnapshot(Date.now()).streamTimeoutCount).toBeUndefined();

    // Advance past 60s grace window: watchdog must NOT hand off the recovered turn.
    advanceMs(60_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();
  });
});
