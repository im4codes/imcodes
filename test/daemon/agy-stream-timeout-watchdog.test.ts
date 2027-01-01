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
    getRecentToolCallEvents: vi.fn(() => []),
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
  let lastThinkingAt: number | undefined;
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
      ...(includeSnapshotFields && lastThinkingAt !== undefined ? {
        lastThinkingAt,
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
    setLastThinkingAt: (at: number | undefined) => {
      lastThinkingAt = at;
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

  it('emits only fixed allowlisted error summaries and validated ISO createdAt in warn ERROR_MESSAGE logs', () => {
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
    expect(debugSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    const retryableMeta = warnSpy.mock.calls[1]?.[0] as Record<string, unknown>;
    expect(retryableMeta.error).toBeUndefined();
    expect(retryableMeta.errorKind).toBe('retryable_error');
    expect(retryableMeta.errorCode).toBe(14);
    expect(retryableMeta.retryableErrorCount).toBe(1);
    expect(retryableMeta.createdAt).toBeUndefined();
    expect(retryableMeta.errorSummary).toBe('connection reset by peer');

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
    const validMeta = warnSpy.mock.calls[2]?.[0] as Record<string, unknown>;
    expect(validMeta.createdAt).toBe('2026-12-30T06:00:00Z');
    expect(validMeta.errorSummary).toBe('retryable error');
    expect(validMeta.retryableErrorCount).toBe(2);
    const invalidDateMeta = warnSpy.mock.calls[3]?.[0] as Record<string, unknown>;
    expect(invalidDateMeta.createdAt).toBeUndefined();
    expect(invalidDateMeta.errorSummary).toBe('unexpected EOF');
    expect(invalidDateMeta.retryableErrorCount).toBe(3);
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

  it('tracks lastThinkingAt and clears stream timeout status hint on non-empty agent_thought_chunk in both authoritative and standard ACP paths while ignoring blank, replaying, cancelled, or idle chunks', () => {
    // 1) Authoritative native-foreground path
    {
      const provider = new AgyAcpProvider('agy');
      const state = makeAgyState('native-thought-auth-1');
      state.agyForeground.authoritative = true;
      const statuses: ProviderStatusUpdate[] = [];
      provider.onStatus((_sid, s) => statuses.push(s));
      (provider as any).sessions.set(state.routeId, state);
      (provider as any).acpToRoute.set(state.acpSessionId, state.routeId);

      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, SAMPLE_STREAM_TIMEOUT_ROW);
      expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBe(1);
      expect(provider.getActiveWorkSnapshot(state.routeId)?.lastThinkingAt).toBeUndefined();
      expect(statuses[statuses.length - 1]).toEqual({ status: 'thinking', label: 'Stream timeout — retrying...' });

      // Blank/whitespace thought chunk must NOT clear, advance lastThinkingAt, or overwrite status hint.
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '   \n\t  ' } },
      });
      expect(state.agyStreamTimeoutCount).toBe(1);
      expect(state.lastThoughtAt).toBeUndefined();
      expect(statuses[statuses.length - 1]).toEqual({ status: 'thinking', label: 'Stream timeout — retrying...' });

      // Replaying must NOT clear or advance lastThinkingAt.
      state.replaying = true;
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking on replay' } },
      });
      expect(state.agyStreamTimeoutCount).toBe(1);
      expect(state.lastThoughtAt).toBeUndefined();
      state.replaying = false;

      // Cancelled must NOT clear or advance lastThinkingAt.
      state.cancelled = true;
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'late thought' } },
      });
      expect(state.agyStreamTimeoutCount).toBe(1);
      expect(state.lastThoughtAt).toBeUndefined();
      state.cancelled = false;

      // Idle (!promptInFlight) must NOT clear or advance lastThinkingAt.
      state.promptInFlight = false;
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'idle thought' } },
      });
      expect(state.agyStreamTimeoutCount).toBe(1);
      expect(state.lastThoughtAt).toBeUndefined();
      state.promptInFlight = true;

      // Live non-empty thought chunk sets lastThinkingAt, clears timeout, and clears retrying status.
      const thoughtAt = Date.now();
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 're-evaluating plan' } },
      });
      expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBeUndefined();
      expect(provider.getActiveWorkSnapshot(state.routeId)?.lastStreamTimeoutAt).toBeUndefined();
      expect(provider.getActiveWorkSnapshot(state.routeId)?.lastThinkingAt).toBe(thoughtAt);
      expect(statuses[statuses.length - 1]).toEqual({ status: null, label: null });

      // Lifecycle settle/cancel clears lastThoughtAt cleanly.
      (provider as any).settleTurn(state.routeId, state, 1, 'end_turn');
      expect(state.lastThoughtAt).toBeUndefined();
      expect(provider.getActiveWorkSnapshot(state.routeId)?.lastThinkingAt).toBeUndefined();
    }

    // 2) Standard ACP path (authoritative = false)
    {
      const provider = new AgyAcpProvider('agy');
      const state = makeAgyState('native-thought-acp-1');
      state.agyForeground.authoritative = false;
      const statuses: ProviderStatusUpdate[] = [];
      provider.onStatus((_sid, s) => statuses.push(s));
      (provider as any).sessions.set(state.routeId, state);
      (provider as any).acpToRoute.set(state.acpSessionId, state.routeId);

      (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, SAMPLE_STREAM_TIMEOUT_ROW);
      expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBe(1);
      expect(provider.getActiveWorkSnapshot(state.routeId)?.lastThinkingAt).toBeUndefined();

      // Blank/whitespace thought chunk must NOT clear, advance lastThinkingAt, or overwrite stream-timeout status hint.
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '   ' } },
      });
      expect(state.agyStreamTimeoutCount).toBe(1);
      expect(state.lastThoughtAt).toBeUndefined();
      expect(statuses[statuses.length - 1]).toEqual({ status: 'thinking', label: 'Stream timeout — retrying...' });

      // Replaying must NOT clear, advance lastThinkingAt, or overwrite stream-timeout status hint.
      state.replaying = true;
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'replayed thought' } },
      });
      expect(state.agyStreamTimeoutCount).toBe(1);
      expect(state.lastThoughtAt).toBeUndefined();
      expect(statuses[statuses.length - 1]).toEqual({ status: 'thinking', label: 'Stream timeout — retrying...' });
      state.replaying = false;

      // Cancelled must NOT clear, advance lastThinkingAt, or overwrite stream-timeout status hint.
      state.cancelled = true;
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'cancelled thought' } },
      });
      expect(state.agyStreamTimeoutCount).toBe(1);
      expect(state.lastThoughtAt).toBeUndefined();
      expect(statuses[statuses.length - 1]).toEqual({ status: 'thinking', label: 'Stream timeout — retrying...' });
      state.cancelled = false;

      // Normal loaded idle with armed stream timeout (!promptInFlight, !cancelled, !stoppedByCancel, agyStreamTimeoutCount=1)
      // must NOT start an autonomous turn, clear timeout, advance lastThinkingAt, or overwrite stream-timeout status hint.
      state.promptInFlight = false;
      state.loaded = true;
      state.cancelled = false;
      state.stoppedByCancel = false;
      const startAutoSpy = vi.spyOn(provider as any, 'startAutonomousTurn');
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'delayed idle thought' } },
      });
      expect(startAutoSpy).not.toHaveBeenCalled();
      expect(state.promptInFlight).toBe(false);
      expect(state.autonomousTurnGeneration).toBeUndefined();
      expect(state.agyStreamTimeoutCount).toBe(1);
      expect(state.lastThoughtAt).toBeUndefined();
      expect(statuses[statuses.length - 1]).toEqual({ status: 'thinking', label: 'Stream timeout — retrying...' });
      state.promptInFlight = true;

      // Live non-empty thought chunk sets lastThinkingAt, clears timeout, and emits normal Thinking... status.
      const thoughtAt = Date.now();
      (provider as any).handleSessionUpdate({
        sessionId: state.acpSessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking after attempt 2' } },
      });
      expect(provider.getActiveWorkSnapshot(state.routeId)?.streamTimeoutCount).toBeUndefined();
      expect(provider.getActiveWorkSnapshot(state.routeId)?.lastStreamTimeoutAt).toBeUndefined();
      expect(provider.getActiveWorkSnapshot(state.routeId)?.lastThinkingAt).toBe(thoughtAt);
      expect(statuses[statuses.length - 1]).toEqual({ status: 'thinking', label: 'Thinking...' });

      // cancel clears lastThoughtAt cleanly.
      void provider.cancel(state.routeId);
      expect(state.lastThoughtAt).toBeUndefined();
    }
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

describe('recoverAgyStalledSession stream timeout observability and 12m/20m silence safety net', () => {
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
    sessionRecordsRef.set(SESSION, { name: SESSION, agentType: 'agy-sdk', projectDir: '/tmp/proj', state: 'running', sessionInstanceId: 'inst-1', createdAt: 1 });
  });

  afterEach(async () => {
    runtimeRef.current = undefined;
    await activeRuntime?.kill().catch(() => {});
    activeRuntime = undefined;
    resetAgyWatchdogStateForTests();
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    vi.restoreAllMocks();
  });

  const advanceMs = (ms: number) => {
    fakeNowMs += ms;
  };
  const flushDispatch = () => new Promise<void>((resolve) => setTimeout(resolve, 15));
  const expectNoChatTimelineEmits = () => {
    const chatCalls = timelineEmitMock.mock.calls.filter(
      ([session, type]) => session === SESSION && (type === 'assistant.text' || type === 'user.message'),
    );
    expect(chatCalls).toEqual([]);
  };

  let activeRuntime: TransportSessionRuntime | undefined;

  async function createStartedRuntime(mock: ReturnType<typeof makeMockProvider>) {
    const config: SessionConfig = { sessionKey: SESSION };
    const runtime = new TransportSessionRuntime(mock.provider, SESSION);
    activeRuntime = runtime;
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

  it('propagates stream timeout and lastThinkingAt fields in diagnostic snapshot and omits them when absent/older', async () => {
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);

    expect(runtime.getDiagnosticSnapshot().streamTimeoutCount).toBeUndefined();
    expect(runtime.getDiagnosticSnapshot().lastStreamTimeoutAt).toBeUndefined();
    expect(runtime.getDiagnosticSnapshot().lastThinkingAt).toBeUndefined();

    const timeoutAt = Date.now();
    mock.setStreamTimeout(1, timeoutAt);
    mock.setLastThinkingAt(timeoutAt + 500);
    expect(runtime.getDiagnosticSnapshot(timeoutAt + 500)).toMatchObject({
      streamTimeoutCount: 1,
      lastStreamTimeoutAt: timeoutAt,
      lastThinkingAt: timeoutAt + 500,
    });

    // Older/partial snapshots omit all optional fields without breaking behavior.
    mock.setIncludeSnapshotFields(false);
    expect(runtime.getDiagnosticSnapshot().streamTimeoutCount).toBeUndefined();
    expect(runtime.getDiagnosticSnapshot().lastStreamTimeoutAt).toBeUndefined();
    expect(runtime.getDiagnosticSnapshot().lastThinkingAt).toBeUndefined();
  });

  it('never triggers fast recovery for streamTimeoutCount 1 or >=2 at 30s, 60s, 2m, or 11m59s (with or without active tool), and still recovers at 12m/20m silence', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);
    const startAt = Date.now();
    mock.setStreamTimeout(1, startAt);

    // 30s, 60s, 2m with count=1: zero recovery, zero cancel, zero chat emits.
    advanceMs(30_000);
    mock.emitStatus('agy-sess-1', { status: 'thinking', label: 'Stream timeout — retrying...' });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    advanceMs(30_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    advanceMs(60_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);

    // Escalate to count=3 and test at 2m and 11m59s: still zero fast kill!
    mock.setStreamTimeout(3, Date.now());
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    advanceMs(10 * 60_000 - 1_000); // 11m59s since startAt
    // Status-only heartbeat does NOT refresh lastProviderOutputAt or lastThinkingAt.
    mock.emitStatus('agy-sess-1', { status: 'thinking', label: 'Stream timeout — retrying...' });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();
    expect(mock.provider.cancel).not.toHaveBeenCalled();
    expectNoChatTimelineEmits();

    // With active tool open at 12m, streamTimeoutCount>=2 MUST NOT bypass 20m ceiling.
    mock.setActiveToolCount(1);
    advanceMs(1_000); // exactly 12m since startAt
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();

    // Drop tool at 12m -> standard 12m watchdog recovers cleanly with diagnostic timeout fields logged.
    mock.setActiveToolCount(0);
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
        noticeCode: DAEMON_USER_NOTICE_CODE.AGY_WATCHDOG_HANDOFF_RECOVERED,
        noticeParams: { minutes: 12 },
      }),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionName: SESSION,
        streamTimeoutCount: 3,
      }),
      'agy watchdog handing off stalled active turn to a fresh session with forced auto-continuation',
    );
    expect(runtime.getDiagnosticSnapshot().lastThinkingAt).toBeUndefined();
  });

  it('counts live lastThinkingAt as active progress past 12m for both recoverAgyStalledSession and recoverSilentActiveTurn, clamps prior-turn timestamps, and does not clear unacked appends', async () => {
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);
    const dispatchStart = (runtime as any)._activeDispatchStartedAt as number;

    // Prior-turn lastThinkingAt strictly OLDER than _activeDispatchStartedAt must be ignored (clamped).
    mock.setLastThinkingAt(dispatchStart - 60_000);
    expect(runtime.getProviderOutputSilenceMs(dispatchStart + 12 * 60_000)).toBe(12 * 60_000);

    // Live thinking chunk 11m into turn keeps both recoverAgyStalledSession and recoverSilentActiveTurn alive at 12m.
    advanceMs(11 * 60_000);
    const thinkingAt = Date.now();
    mock.setLastThinkingAt(thinkingAt);
    advanceMs(2 * 60_000); // 13m since dispatch start, only 2m since thinkingAt
    expect(runtime.getProviderOutputSilenceMs(Date.now())).toBe(2 * 60_000);
    expect(runtime.recoverSilentActiveTurn({ staleMs: 12 * 60_000, nowMs: Date.now() })).toBe(false);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();

    // Once thinking stops for 12m (14m since thinkingAt, 25m since dispatch start), watchdog recovers cleanly.
    advanceMs(10 * 60_000); // 12m since thinkingAt
    handoffSessionConversationMock.mockImplementationOnce(async (_rec, _link, _arg, opts) => {
      opts?.onOutcome?.({ status: 'completed' });
    });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
  });

  it('does not clear unacknowledged active appends on live thought chunks, so stuck appends still recover at 12m', async () => {
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);
    expect(runtime.send('steer-1', 'steer-msg-1', undefined, undefined, {
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
      timelineCommitted: true,
    })).toBe('queued');
    for (let i = 0; i < 40 && (runtime.getDiagnosticSnapshot().unacknowledgedActiveAppendCount ?? 0) < 1; i += 1) {
      await flushDispatch();
    }
    expect(mock.provider.notifyActiveDelegation).toHaveBeenCalledTimes(1);
    expect(runtime.getDiagnosticSnapshot().unacknowledgedActiveAppendCount).toBe(1);
    advanceMs(12 * 60_000);
    mock.setLastThinkingAt(Date.now()); // live thinking keeps providerOutputSilenceMs = 0, but appendTimedOut = true
    expect(runtime.getDiagnosticSnapshot(Date.now()).providerOutputSilenceMs).toBe(0);
    expect(runtime.getDiagnosticSnapshot(Date.now()).unacknowledgedActiveAppendCount).toBe(1);
    handoffSessionConversationMock.mockImplementationOnce(async (_rec, _link, _arg, opts) => {
      opts?.onOutcome?.({ status: 'completed' });
    });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
  });

  it('recovers at 20m ceiling when an active tool hangs even after stream timeout ERROR_MESSAGE', async () => {
    const mock = makeMockProvider('agy-sdk');
    const runtime = await createStartedRuntime(mock);
    const startAt = Date.now();
    mock.setActiveToolCount(1);
    mock.setStreamTimeout(2, startAt);

    // At 19m59s with active tool: still protected!
    advanceMs(20 * 60_000 - 1_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();

    // At 20m with active tool: recovers via standard 20m ceiling.
    advanceMs(1_000);
    handoffSessionConversationMock.mockImplementationOnce(async (_rec, _link, _arg, opts) => {
      opts?.onOutcome?.({ status: 'completed' });
    });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
    expect(runtime.getDiagnosticSnapshot().streamTimeoutCount).toBe(2);
  });

  it('clears stream timeout status hint on authoritative agent_thought_chunk and keeps thinking turn alive past 12m', async () => {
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
    await runtime.initialize(config);
    (runtime as any)._providerSessionId = state.routeId;
    (runtime as any)._activeTurn = true;
    (runtime as any)._sending = true;
    (runtime as any)._activeDispatchStartedAt = Date.now();
    (runtime as any)._lastProviderOutputAt = Date.now();
    runtimeRef.current = runtime;

    // Stream timeout emitted, then attempt 2 streams reasoning at 10m.
    (provider as any).handleAgyTranscriptRow(state.routeId, state, state.acpSessionId, SAMPLE_STREAM_TIMEOUT_ROW);
    expect(runtime.getDiagnosticSnapshot(Date.now()).streamTimeoutCount).toBe(1);
    advanceMs(10 * 60_000);
    (provider as any).handleSessionUpdate({
      sessionId: state.acpSessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'deep reasoning in attempt 2' } },
    });
    expect(runtime.getDiagnosticSnapshot(Date.now()).streamTimeoutCount).toBeUndefined();
    expect(runtime.getDiagnosticSnapshot(Date.now()).lastThinkingAt).toBe(Date.now());

    // Advance 3m (13m since dispatch start, only 3m since last thought): must NOT trigger 12m watchdog.
    advanceMs(3 * 60_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(handoffSessionConversationMock).not.toHaveBeenCalled();

    // Advance another 9m (12m since last thought): recovers cleanly via standard 12m watchdog.
    advanceMs(9 * 60_000);
    handoffSessionConversationMock.mockImplementationOnce(async (_rec, _link, _arg, opts) => {
      opts?.onOutcome?.({ status: 'completed' });
    });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(handoffSessionConversationMock).toHaveBeenCalledTimes(1);
  });

  it('preserves redacted handoffNote across failed_post_teardown relaunch retry and continuation_failed retry without duplicating pending pack notes', async () => {
    const provider = makeMockProvider();
    const config: SessionConfig = { sessionKey: SESSION };
    const runtime = new TransportSessionRuntime(provider.provider, SESSION);
    activeRuntime = runtime;
    await runtime.initialize(config);
    (runtime as any)._activeTurn = true;
    (runtime as any)._sending = true;
    (runtime as any)._activeDispatchStartedAt = Date.now();
    (runtime as any)._lastProviderOutputAt = Date.now();
    provider.setStreamTimeout(2, Date.now());
    await provider.provider.send('agy-sess-1', 'work');
    runtimeRef.current = runtime;

    advanceMs(12 * 60_000);
    let capturedInitialNote: string | undefined;
    handoffSessionConversationMock.mockImplementationOnce(async (_rec, _link, _arg, opts) => {
      capturedInitialNote = opts?.handoffNote;
      runtimeRef.current = undefined;
      opts?.onOutcome?.({ status: 'failed_post_teardown', error: new Error('boom'), resetToken: 1 });
    });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(capturedInitialNote).toContain('2 upstream stream idle timeouts');

    // Relaunch retry (after cooldown) must carry the exact same redacted handoffNote.
    advanceMs(5 * 60_000);
    let capturedRelaunchNote: string | undefined;
    handoffSessionConversationMock.mockImplementationOnce(async (_rec, _link, _arg, opts) => {
      capturedRelaunchNote = opts?.handoffNote;
      runtimeRef.current = runtime;
      opts?.onOutcome?.({ status: 'continuation_failed', error: new Error('send rejected'), resetToken: 1, targetRuntime: runtime });
    });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    expect(capturedRelaunchNote).toContain('2 upstream stream idle timeouts');

    // Continuation retry with NO pending pack must include the recovery note in the sent prompt.
    (runtime as any)._activeTurn = false;
    (runtime as any)._sending = false;
    await provider.provider.cancel('agy-sess-1');
    const sentPrompts: string[] = [];
    vi.spyOn(runtime, 'send').mockImplementation((msg: string) => {
      sentPrompts.push(msg);
      return 'sent';
    });
    advanceMs(5 * 60_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(sentPrompts).toHaveLength(1);
    expect(sentPrompts[0]).toContain(capturedRelaunchNote!);

    // When a pending handoff pack/fallback note is already on the runtime, continuation retry
    // must NOT duplicate the note inside the prompt body.
    resetAgyWatchdogStateForTests();
    (runtime as any)._activeTurn = true;
    (runtime as any)._sending = true;
    (runtime as any)._activeDispatchStartedAt = Date.now();
    (runtime as any)._lastProviderOutputAt = Date.now();
    provider.setStreamTimeout(1, Date.now());
    await provider.provider.send('agy-sess-1', 'work-2');
    runtime.setPendingHandoffFallbackNote('Watchdog recovery note: test');
    advanceMs(12 * 60_000);
    handoffSessionConversationMock.mockImplementationOnce(async (_rec, _link, _arg, opts) => {
      opts?.onOutcome?.({ status: 'continuation_failed', error: new Error('send rejected'), resetToken: 1, targetRuntime: runtime });
    });
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(false);
    (runtime as any)._activeTurn = false;
    (runtime as any)._sending = false;
    await provider.provider.cancel('agy-sess-1');
    sentPrompts.length = 0;
    advanceMs(5 * 60_000);
    expect(await recoverAgyStalledSession({ name: SESSION, agentType: 'agy-sdk' }, Date.now())).toBe(true);
    expect(sentPrompts).toEqual(['Continue the interrupted work.']);
  });
});
