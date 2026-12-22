/**
 * Tests for src/daemon/transport-relay.ts
 *
 * The relay was rewritten to emit through timelineEmitter (same bus as
 * CC/Codex/Gemini JSONL watchers) instead of sending raw WS messages.
 * These tests verify that wireProviderToRelay correctly maps provider
 * callbacks to timeline events, and that broadcastProviderStatus still
 * uses the sendToServer channel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Module mocks (must be hoisted before any imports) ───────────────────────

const getSessionMock = vi.hoisted(() => vi.fn());
const getCachedPresetContextWindowMock = vi.hoisted(() => vi.fn());
const timelineListeners = vi.hoisted(() => [] as Array<(event: any) => void>);

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    emit: vi.fn(),
    on: vi.fn((cb: (event: any) => void) => {
      timelineListeners.push(cb);
      return () => {
        const idx = timelineListeners.indexOf(cb);
        if (idx >= 0) timelineListeners.splice(idx, 1);
      };
    }),
  },
}));

vi.mock('../../src/daemon/transport-history.js', () => ({
  appendTransportEvent: vi.fn().mockResolvedValue(undefined),
}));

// Mock resolveSessionName to return identity mapping (providerSid === sessionName for tests)
vi.mock('../../src/agent/session-manager.js', () => ({
  resolveSessionName: (providerSid: string) => providerSid,
  getTransportRuntime: vi.fn(),
}));

vi.mock('../../src/store/session-store.js', () => ({
  getSession: getSessionMock,
}));

vi.mock('../../src/daemon/cc-presets.js', () => ({
  getCachedPresetContextWindow: getCachedPresetContextWindowMock,
}));

// ── Imports after mocks ──────────────────────────────────────────────────────

import {
  setTransportRelaySend,
  setTransportToolExecutionEvaluator,
  wireProviderToRelay,
  emitTransportUserMessage,
  broadcastProviderStatus,
  markBlockingAskQuestionCancelled,
  promotePrematureBlockingAskQuestion,
  __testing__ as relayTesting,
} from '../../src/daemon/transport-relay.js';

import { timelineEmitter } from '../../src/daemon/timeline-emitter.js';
import { appendTransportEvent } from '../../src/daemon/transport-history.js';

import {
  PROVIDER_CANCEL_ORIGINS,
  PROVIDER_ERROR_CODES,
  SDK_TURN_LOST_RECOVERY_CLASSIFIERS,
  SDK_TURN_LOST_RECOVERY_PHASES,
  SDK_TURN_LOST_RECOVERY_REASON,
  SDK_TURN_LOST_RECOVERY_STATUS,
  SDK_TURN_LOST_REPLAY_DECISIONS,
  sanitizeSdkTurnLostRecoveryMetadata,
  isSdkTurnLostRecovery,
  type TransportProvider,
} from '../../src/agent/transport-provider.js';
import { AgySubagentTracker } from '../../src/agent/agy-subagents.js';
import { AgySdkProvider } from '../../src/agent/providers/agy-sdk.js';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AgentMessage, MessageDelta, ToolCallEvent } from '../../shared/agent-message.js';
import { TRANSPORT_EVENT, TRANSPORT_MSG } from '../../shared/transport-events.js';
import { SESSION_CONTROL_METADATA_COMMAND_FIELD } from '../../shared/session-control-commands.js';
import type { SdkSubagentDetail } from '../../shared/sdk-subagent-status.js';
import {
  SDK_SUBAGENT_DETAIL_KIND,
  SDK_SUBAGENT_PROVIDERS,
  SDK_SUBAGENT_PROVIDER_KINDS,
  SDK_SUBAGENT_SCHEMA_VERSION,
  SDK_SUBAGENT_STATUS,
} from '../../shared/sdk-subagent-status.js';

// ── Mock provider factory ────────────────────────────────────────────────────

type DeltaCb = (sessionId: string, delta: MessageDelta) => void;
type CompleteCb = (sessionId: string, message: AgentMessage) => void;
type MockProviderError = { code: string; message: string; recoverable: boolean; details?: unknown };
type ErrorCb = (sessionId: string, error: MockProviderError) => void;
type ToolCb = (sessionId: string, tool: ToolCallEvent) => void;
type StatusCb = (sessionId: string, status: { status: string | null; label?: string | null }) => void;
type UsageCb = (sessionId: string, update: { messageId?: string; finalized?: boolean; usage?: Record<string, unknown>; model?: string }) => void;
type ApprovalCb = (sessionId: string, request: { id: string; description: string; tool?: string }) => void;

function makeMockProvider(opts?: {
  blockingQuestions?: boolean;
  hasPendingQuestion?: (sid: string, expectedToolUseId?: string) => boolean;
}) {
  let deltaCb: DeltaCb | undefined;
  let completeCb: CompleteCb | undefined;
  let errorCb: ErrorCb | undefined;
  let toolCb: ToolCb | undefined;
  let statusCb: StatusCb | undefined;
  let usageCb: UsageCb | undefined;
  let approvalCb: ApprovalCb | undefined;

  return {
    provider: {
      onDelta: (cb: DeltaCb) => { deltaCb = cb; return () => { deltaCb = undefined; }; },
      onComplete: (cb: CompleteCb) => { completeCb = cb; return () => { completeCb = undefined; }; },
      onError: (cb: ErrorCb) => { errorCb = cb; return () => { errorCb = undefined; }; },
      onToolCall: (cb: ToolCb) => { toolCb = cb; },
      onStatus: (cb: StatusCb) => { statusCb = cb; return () => { statusCb = undefined; }; },
      onUsage: (cb: UsageCb) => { usageCb = cb; return () => { usageCb = undefined; }; },
      onApprovalRequest: (cb: ApprovalCb) => { approvalCb = cb; },
      ...(opts?.blockingQuestions
        ? {
            resolvePendingQuestion: vi.fn(() => true),
            hasPendingQuestion: opts?.hasPendingQuestion ?? (() => true),
          }
        : opts?.hasPendingQuestion
          ? { hasPendingQuestion: opts.hasPendingQuestion }
          : {}),
    } as unknown as TransportProvider,
    fireDelta: (sid: string, delta: MessageDelta) => deltaCb?.(sid, delta),
    fireComplete: (sid: string, msg: AgentMessage) => completeCb?.(sid, msg),
    fireError: (sid: string, err: MockProviderError) => errorCb?.(sid, err),
    fireTool: (sid: string, tool: ToolCallEvent) => toolCb?.(sid, tool),
    fireStatus: (sid: string, status: { status: string | null; label?: string | null }) => statusCb?.(sid, status),
    fireUsage: (sid: string, update: { messageId?: string; finalized?: boolean; usage?: Record<string, unknown>; model?: string }) => usageCb?.(sid, update),
    fireApproval: (sid: string, request: { id: string; description: string; tool?: string }) => approvalCb?.(sid, request),
  };
}

function makeDelta(overrides: Partial<MessageDelta> = {}): MessageDelta {
  return {
    messageId: 'msg-1',
    type: 'text',
    delta: 'hello ',
    role: 'assistant',
    ...overrides,
  };
}

function makeMessage(overrides: Partial<AgentMessage> = {}): AgentMessage {
  return {
    id: 'msg-1',
    sessionId: 'sess-1',
    kind: 'text',
    role: 'assistant',
    content: 'hello world',
    timestamp: Date.now(),
    status: 'complete',
    ...overrides,
  };
}

function makeSdkSubagentDetail(overrides: {
  summary?: string;
  input?: SdkSubagentDetail['input'];
  output?: string;
  raw?: unknown;
  meta?: Partial<SdkSubagentDetail['meta']>;
} = {}): SdkSubagentDetail {
  return {
    kind: SDK_SUBAGENT_DETAIL_KIND,
    summary: overrides.summary ?? 'Working in child agent',
    ...(overrides.input !== undefined ? { input: overrides.input } : {}),
    ...(overrides.output !== undefined ? { output: overrides.output } : {}),
    ...(overrides.raw !== undefined ? { raw: overrides.raw } : {}),
    meta: {
      isSdkSubagent: true,
      schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
      provider: SDK_SUBAGENT_PROVIDERS.CLAUDE_CODE_SDK,
      providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
      canonicalKey: 'claude:sess-sdk:task-1',
      normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
      active: true,
      terminal: false,
      taskId: 'task-1',
      ...overrides.meta,
    },
  };
}

function makeSdkTurnLostDetails(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    reason: SDK_TURN_LOST_RECOVERY_REASON,
    localSessionKey: 'sess-lost',
    sessionName: 'sess-lost',
    providerId: 'codex-sdk',
    providerSessionId: 'sess-lost',
    threadId: 'thread-1',
    turnId: 'turn-1',
    activityGeneration: 7,
    leaseStartedAt: 1_800_000_000_000,
    lastStrongActivityAt: 1_800_000_010_000,
    heartbeatStartedAt: 1_800_000_060_000,
    heartbeatCompletedAt: 1_800_000_060_120,
    heartbeatDurationMs: 120,
    silenceDurationMs: 50_000,
    heartbeatFailureCount: 1,
    classifier: SDK_TURN_LOST_RECOVERY_CLASSIFIERS.IDLE_MISSING_TURN,
    attempt: 1,
    correlationId: 'sdk-turn-lost-correlation-1',
    replayDecision: SDK_TURN_LOST_REPLAY_DECISIONS.PENDING,
    ...overrides,
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('transport-relay (timeline-emitter based)', () => {
  let send: ReturnType<typeof vi.fn>;
  let emitMock: ReturnType<typeof vi.fn>;
  let appendMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Clear module-global per-session relay state so a prior test's in-flight
    // message can't leak a finalize emit into the next test.
    relayTesting.resetRelayState();
    send = vi.fn();
    setTransportRelaySend(send);

    emitMock = vi.mocked(timelineEmitter.emit);
    appendMock = vi.mocked(appendTransportEvent);
    emitMock.mockClear();
    appendMock.mockClear();
    getSessionMock.mockReset();
    getCachedPresetContextWindowMock.mockReset();
  });

  afterEach(() => {
    setTransportRelaySend(() => {});
  });

  // ── wireProviderToRelay — onDelta ────────────────────────────────────────

  describe('onDelta', () => {
    it('accumulates text and emits assistant.text with streaming true', () => {
      const { provider, fireDelta } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-a', makeDelta({ messageId: 'msg-x', delta: 'hi ' }));

      expect(emitMock).toHaveBeenCalledOnce();
      const [sessionId, type, payload] = emitMock.mock.calls[0];
      expect(sessionId).toBe('sess-a');
      expect(type).toBe('assistant.text');
      expect(payload.streaming).toBe(true);
      expect(payload.text).toBe('hi ');
    });

    it('uses stable eventId format transport:{sessionId}:{messageId}', () => {
      const { provider, fireDelta } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-a', makeDelta({ messageId: 'msg-abc', delta: 'yo' }));

      const opts = emitMock.mock.calls[0][3];
      expect(opts.eventId).toBe('transport:sess-a:msg-abc');
    });

    it('throttles streaming updates to at most one emit every 40ms and keeps the latest text', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireDelta } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-a', makeDelta({ messageId: 'msg-throttle', delta: 'a' }));
      fireDelta('sess-a', makeDelta({ messageId: 'msg-throttle', delta: 'ab' }));
      fireDelta('sess-a', makeDelta({ messageId: 'msg-throttle', delta: 'abc' }));

      expect(emitMock).toHaveBeenCalledTimes(1);
      expect(emitMock.mock.calls[0][2].text).toBe('a');

      vi.advanceTimersByTime(39);
      expect(emitMock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      expect(emitMock).toHaveBeenCalledTimes(2);
      expect(emitMock.mock.calls[1][2].text).toBe('abc');

      vi.useRealTimers();
    });

    it('forwards the delegation-claim projection onto the finalized assistant.text event', () => {
      // Without this the projection stops at the daemon: the relay reads
      // metadata only for usage/model, so the UI would have no authority fact
      // to render and would be left with the prose alone -- the exact gap.
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      const claim = {
        status: 'substantiated',
        dispatches: [{
          dispatchId: 'dsp-1', taskId: 'tsk-1', assignmentId: 'asg-1',
          deliveries: [{ target: 'deck-worker', status: 'delivered' }],
        }],
      };
      fireComplete('sess-claim', {
        id: 'msg-claim', sessionId: 'sess-claim', kind: 'text', role: 'assistant',
        content: 'done', timestamp: Date.now(), status: 'complete',
        metadata: { delegationClaim: claim },
      } as AgentMessage);

      const finalized = emitMock.mock.calls
        .filter((c) => c[1] === 'assistant.text')
        .map((c) => c[2])
        .filter((payload) => payload.streaming === false);
      expect(finalized).toHaveLength(1);
      expect(
        finalized[0].delegationClaim,
        'the authority projection must reach the timeline payload',
      ).toEqual(claim);
    });

    it('drops a legacy machine-control-only claim before timeline persistence', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);
      fireComplete('sess-ocu', {
        id: 'msg-ocu', sessionId: 'sess-ocu', kind: 'text', role: 'assistant',
        content: 'done', timestamp: Date.now(), status: 'complete',
        metadata: { delegationClaim: {
          status: 'substantiated',
          dispatches: [{
            dispatchId: 'mcp-ocu', kind: 'machine-control', tool: 'computer_use_call', machine: 'local',
            deliveries: [{ target: 'local', status: 'delivered' }],
          }],
        } },
      } as AgentMessage);
      const finalized = emitMock.mock.calls
        .filter((c) => c[1] === 'assistant.text')
        .map((c) => c[2])
        .find((payload) => payload.streaming === false);
      expect(finalized).toBeDefined();
      expect(Object.keys(finalized)).not.toContain('delegationClaim');
    });

    it('omits the delegation-claim key entirely when the turn carried no projection', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);
      fireComplete('sess-noclaim', {
        id: 'msg-noclaim', sessionId: 'sess-noclaim', kind: 'text', role: 'assistant',
        content: 'hi', timestamp: Date.now(), status: 'complete',
      } as AgentMessage);
      const finalized = emitMock.mock.calls
        .filter((c) => c[1] === 'assistant.text')
        .map((c) => c[2])
        .filter((payload) => payload.streaming === false);
      expect(finalized).toHaveLength(1);
      expect(Object.keys(finalized[0])).not.toContain('delegationClaim');
    });

    it('finalizes the previous message (full text, streaming:false) when messageId changes', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireDelta } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-a', makeDelta({ messageId: 'msg-old', delta: 'old-a' }));   // emits streaming:true 'old-a'
      fireDelta('sess-a', makeDelta({ messageId: 'msg-old', delta: 'old-ab' }));  // throttled (buffered)
      fireDelta('sess-a', makeDelta({ messageId: 'msg-new', delta: 'new-a' }));   // boundary → finalize msg-old

      const textCalls = emitMock.mock.calls.filter(c => c[1] === 'assistant.text');
      // 1) live 'old-a' (streaming), 2) finalize 'old-ab' (streaming:false — the
      //    buffered tail must NOT be lost), 3) live 'new-a' (streaming).
      expect(textCalls).toHaveLength(3);
      expect(textCalls[0][2]).toMatchObject({ text: 'old-a', streaming: true });
      expect(textCalls[1][2]).toMatchObject({ text: 'old-ab', streaming: false });
      expect(textCalls[2][2]).toMatchObject({ text: 'new-a', streaming: true });
      // The finalized previous message is persisted (written to the timeline store).
      expect(appendMock.mock.calls.some(c => c[1]?.type === 'assistant.text' && c[1]?.text === 'old-ab')).toBe(true);

      // No DUPLICATE finalize/flush of the stale buffered update later.
      vi.advanceTimersByTime(500);
      const after = emitMock.mock.calls.filter(c => c[1] === 'assistant.text');
      expect(after).toHaveLength(3);

      vi.useRealTimers();
    });

    it('persists EVERY message of a multi-message turn (codex agentMessage-per-tool-round)', () => {
      // Regression: codex emits multiple agentMessage items per turn (one per
      // tool round), each a new messageId. The relay only finalized the LAST
      // message (via onComplete); earlier messages stayed streaming:true and
      // never reached the timeline store, so they vanished on refresh — the
      // user got a push notification + live ctx but a blank/partial timeline.
      const { provider, fireDelta, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      // Message 1 (before a tool round) — cumulative deltas.
      fireDelta('sess-multi', makeDelta({ messageId: 'item-1', delta: 'Let me check.' }));
      // Message 2 (after the tool round) — new messageId.
      fireDelta('sess-multi', makeDelta({ messageId: 'item-2', delta: 'The answer is 42.' }));
      // Turn completes on the last message.
      fireComplete('sess-multi', makeMessage({ id: 'item-2', content: 'The answer is 42.' }));

      // Both messages must be PERSISTED (streaming:false) to the timeline store.
      const persisted = appendMock.mock.calls
        .filter(c => c[1]?.type === 'assistant.text')
        .map(c => c[1]?.text);
      expect(persisted).toContain('Let me check.');   // finalized at the item-1→item-2 boundary
      expect(persisted).toContain('The answer is 42.'); // finalized by onComplete

      // Each persisted under its own stable eventId (separate bubbles).
      const finals = emitMock.mock.calls
        .filter(c => c[1] === 'assistant.text' && c[2]?.streaming === false);
      expect(finals.map(c => c[3]?.eventId)).toEqual(
        expect.arrayContaining(['transport:sess-multi:item-1', 'transport:sess-multi:item-2']),
      );
    });

    it('immediately cancels throttle and persists delta.final=true while avoiding duplicate onComplete', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireDelta, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      // 1) Non-authoritative chunk streams 'Checking' (first frame emits streaming:true),
      //    then 'Checking service' is buffered in throttle, then final:true flushes immediately.
      fireDelta('sess-final', makeDelta({ messageId: 'msg-1', delta: 'Checking' }));
      fireDelta('sess-final', makeDelta({ messageId: 'msg-1', delta: 'Checking service' }));
      fireDelta('sess-final', makeDelta({ messageId: 'msg-1', delta: 'Checking service status.', final: true }));

      const finalsBeforeComplete = emitMock.mock.calls.filter(
        (c) => c[1] === 'assistant.text' && c[2]?.streaming === false,
      );
      expect(finalsBeforeComplete).toHaveLength(1);
      expect(finalsBeforeComplete[0]![2]).toMatchObject({ text: 'Checking service status.', streaming: false });
      expect(finalsBeforeComplete[0]![3]).toMatchObject({ eventId: 'transport:sess-final:msg-1' });
      expect(appendMock.mock.calls.filter((c) => c[1]?.type === 'assistant.text')).toHaveLength(1);

      // Advancing timers must not emit a stale throttled streaming:true frame over streaming:false.
      vi.advanceTimersByTime(500);
      const afterWait = emitMock.mock.calls.filter((c) => c[1] === 'assistant.text');
      expect(afterWait).toHaveLength(2); // 1 live streaming:true ('Checking') + 1 streaming:false ('Checking service status.')

      // 2) Later onComplete with the exact same messageId + content must NOT emit a duplicate assistant.text,
      //    while still emitting usage.update.
      fireComplete('sess-final', makeMessage({
        id: 'msg-1',
        content: 'Checking service status.',
        metadata: { usage: { input_tokens: 120, output_tokens: 30, model_context_window: 200000 } },
      }));
      expect(emitMock.mock.calls.filter((c) => c[1] === 'assistant.text' && c[2]?.streaming === false)).toHaveLength(1);
      expect(appendMock.mock.calls.filter((c) => c[1]?.type === 'assistant.text')).toHaveLength(1);
      expect(emitMock.mock.calls.some((c) => c[1] === 'usage.update' && c[2]?.inputTokens === 120)).toBe(true);

      // 3) Multiple mid-turn final:true messages followed by an empty onComplete skip empty bubble emission.
      emitMock.mockClear();
      appendMock.mockClear();
      fireDelta('sess-final', makeDelta({ messageId: 'step-a', delta: 'First schedule reply', final: true }));
      fireDelta('sess-final', makeDelta({ messageId: 'step-b', delta: 'Second schedule reply', final: true }));
      fireComplete('sess-final', makeMessage({
        id: 'empty-end',
        content: '',
        metadata: { usage: { input_tokens: 200, output_tokens: 40, model_context_window: 200000 } },
      }));
      const persistedTexts = appendMock.mock.calls
        .filter((c) => c[1]?.type === 'assistant.text')
        .map((c) => c[1]?.text);
      expect(persistedTexts).toEqual(['First schedule reply', 'Second schedule reply']);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'assistant.text' && c[2]?.streaming === false)).toHaveLength(2);
      expect(emitMock.mock.calls.some((c) => c[1] === 'usage.update' && c[2]?.inputTokens === 200)).toBe(true);

      vi.useRealTimers();
    });

    it('throttles independently per session', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireDelta } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-a', makeDelta({ messageId: 'msg-a', delta: 'A1' }));
      fireDelta('sess-a', makeDelta({ messageId: 'msg-a', delta: 'A2' }));
      fireDelta('sess-b', makeDelta({ messageId: 'msg-b', delta: 'B1' }));
      fireDelta('sess-b', makeDelta({ messageId: 'msg-b', delta: 'B2' }));

      expect(emitMock.mock.calls.filter(c => c[1] === 'assistant.text')).toHaveLength(2);
      vi.advanceTimersByTime(40);

      const textCalls = emitMock.mock.calls.filter(c => c[1] === 'assistant.text');
      expect(textCalls).toHaveLength(4);
      expect(textCalls.filter(c => c[0] === 'sess-a').map(c => c[2].text)).toEqual(['A1', 'A2']);
      expect(textCalls.filter(c => c[0] === 'sess-b').map(c => c[2].text)).toEqual(['B1', 'B2']);

      vi.useRealTimers();
    });

    it('does NOT cache to JSONL via appendTransportEvent', () => {
      const { provider, fireDelta } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-a', makeDelta({ messageId: 'msg-1', delta: 'hello' }));

      expect(appendMock).not.toHaveBeenCalled();
    });

    it('does NOT call sendToServer', () => {
      const { provider, fireDelta } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-a', makeDelta({ messageId: 'msg-1', delta: 'hello' }));

      expect(send).not.toHaveBeenCalled();
    });

    it('keeps separate accumulators for different sessions', () => {
      const { provider, fireDelta } = makeMockProvider();
      wireProviderToRelay(provider);

      // Use unique messageIds to avoid accumulator bleed from prior tests
      fireDelta('sess-aa', makeDelta({ messageId: 'msg-separate-a', delta: 'A' }));
      fireDelta('sess-bb', makeDelta({ messageId: 'msg-separate-b', delta: 'B' }));

      // sess-aa accumulator should only have 'A', sess-bb only 'B'
      const sessACall = emitMock.mock.calls.find(c => c[0] === 'sess-aa');
      const sessBCall = emitMock.mock.calls.find(c => c[0] === 'sess-bb');
      expect(sessACall![2].text).toBe('A');
      expect(sessBCall![2].text).toBe('B');
    });
  });

  // ── wireProviderToRelay — onComplete ─────────────────────────────────────

  describe('onComplete', () => {
    it('emits assistant.text with streaming false and uses message.content for final text', () => {
      const { provider, fireDelta, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-1', makeDelta({ messageId: 'msg-2', delta: 'part1 ' }));
      fireDelta('sess-1', makeDelta({ messageId: 'msg-2', delta: 'part2' }));
      emitMock.mockClear();

      fireComplete('sess-1', makeMessage({ id: 'msg-2', content: 'part1 part2' }));

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall).toBeDefined();
      expect(textCall![2].streaming).toBe(false);
      // Uses message.content as authoritative final text
      expect(textCall![2].text).toBe('part1 part2');
    });

    it('does not render provider compact control completions as assistant text', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireComplete('sess-1', makeMessage({
        id: 'msg-compact',
        kind: 'system',
        role: 'system',
        content: 'Context compressed.',
        metadata: { [SESSION_CONTROL_METADATA_COMMAND_FIELD]: 'compact' },
      }));

      expect(emitMock.mock.calls.filter(c => c[1] === 'assistant.text')).toHaveLength(0);
    });

    it('emits usage.update using current usage semantics when completion metadata includes model and usage', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireComplete('sess-1', makeMessage({
        id: 'msg-usage',
        metadata: {
          model: 'qwen3-coder-plus',
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_creation_input_tokens: 15,
            cache_read_input_tokens: 5,
          },
        },
      }));

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall).toBeDefined();
      expect(usageCall![2]).toMatchObject({
        inputTokens: 115,
        cacheTokens: 5,
        model: 'qwen3-coder-plus',
      });
      expect(usageCall![3]).toMatchObject({
        eventId: 'transport:sess-1:msg-usage:usage',
      });
    });

    it('emits Codex SDK current-window context usage instead of cumulative billing usage', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireComplete('sess-1', makeMessage({
        id: 'msg-codex-usage',
        metadata: {
          model: 'gpt-5.4-mini',
          usage: {
            // CodexSdkProvider normalizes app-server tokenUsage.last into the
            // provider-neutral fields and keeps tokenUsage.total only as diagnostics.
            input_tokens: 9_000,
            cached_input_tokens: 3_000,
            cache_read_input_tokens: 3_000,
            output_tokens: 200,
            model_context_window: 258_400,
            codex_total_input_tokens: 140_000,
            codex_last_input_tokens: 12_000,
            codex_last_cached_input_tokens: 3_000,
          },
        },
      }));

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall).toBeDefined();
      expect(usageCall![2]).toMatchObject({
        inputTokens: 9_000,
        cacheTokens: 3_000,
        model: 'gpt-5.4-mini',
        contextWindow: 258_400,
        contextWindowSource: 'provider',
      });
      expect(Number(usageCall![2].inputTokens) + Number(usageCall![2].cacheTokens)).toBe(12_000);
    });

    it('emits provider usage updates as streaming-only events outside message completion', () => {
      const { provider, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);

      fireUsage('sess-1', {
        model: 'gpt-5.5',
        usage: {
          input_tokens: 42_000,
          cache_read_input_tokens: 8_000,
          cached_input_tokens: 8_000,
          model_context_window: 258_400,
        },
      });

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall).toBeDefined();
      expect(usageCall![2]).toMatchObject({
        inputTokens: 42_000,
        cacheTokens: 8_000,
        model: 'gpt-5.5',
        contextWindow: 258_400,
        contextWindowSource: 'provider',
        streaming: true,
      });
      expect(usageCall![3]).toMatchObject({
        eventId: 'transport:sess-1:usage:usage',
      });
    });

    it('persists a finalized late provider usage frame on its completed message id', () => {
      const { provider, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);

      fireUsage('sess-1', {
        messageId: 'msg-late-usage',
        finalized: true,
        model: 'MiniMax-M3',
        usage: { input_tokens: 12_000, cache_read_input_tokens: 700_000 },
      });

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall?.[2]).toMatchObject({
        inputTokens: 12_000,
        cacheTokens: 700_000,
        streaming: false,
      });
      expect(usageCall?.[3]).toMatchObject({
        eventId: 'transport:sess-1:msg-late-usage:usage',
      });
    });

    it('uses the current preset window instead of a stale launch-time session copy', () => {
      getSessionMock.mockReturnValue({
        name: 'sess-1',
        ccPreset: 'MiniMax',
        presetContextWindow: 200_000,
        activeModel: 'MiniMax-M3',
      });
      getCachedPresetContextWindowMock.mockReturnValue(1_000_000);
      const { provider, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);

      fireUsage('sess-1', {
        model: 'MiniMax-M3',
        usage: { input_tokens: 12_000, cache_read_input_tokens: 700_000 },
      });

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall?.[2]).toMatchObject({
        inputTokens: 12_000,
        cacheTokens: 700_000,
        contextWindow: 1_000_000,
        contextWindowSource: 'preset',
      });
    });

    it('keeps the configured preset window authoritative over model-family inference', () => {
      getSessionMock.mockReturnValue({
        name: 'sess-1',
        ccPreset: 'LongContext',
        presetContextWindow: 200_000,
        activeModel: 'claude-haiku-4-5',
      });
      getCachedPresetContextWindowMock.mockReturnValue(1_000_000);
      const { provider, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);

      fireUsage('sess-1', {
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 100_000, cache_read_input_tokens: 0 },
      });

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall?.[2]).toMatchObject({
        inputTokens: 100_000,
        contextWindow: 1_000_000,
        contextWindowSource: 'preset',
      });
    });

    it('keeps active ccPreset contextWindow authoritative over gateway fallback providerContextWindow (258400 and 200000) while preserving provider precedence without preset', async () => {
      const { resolveSessionContextWindow } = await import('../../src/daemon/session-context-window.js');
      getSessionMock.mockReturnValue({
        name: 'sess-byok',
        ccPreset: 'sc117-qwen',
        presetContextWindow: 458_000,
        activeModel: 'qwen3.8-27b',
      });
      getCachedPresetContextWindowMock.mockReturnValue(458_000);

      expect(resolveSessionContextWindow('sess-byok', 258_400, 'qwen3.8-27b')).toMatchObject({
        contextWindow: 458_000,
        source: 'preset',
      });
      expect(resolveSessionContextWindow('sess-byok', 200_000, 'qwen3.8-27b')).toMatchObject({
        contextWindow: 458_000,
        source: 'preset',
      });

      const { provider, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);
      fireUsage('sess-byok', {
        model: 'qwen3.8-27b',
        usage: { input_tokens: 10_000, model_context_window: 258_400 },
      });
      const presetFrame = emitMock.mock.calls.find((c) => c[0] === 'sess-byok' && c[1] === 'usage.update');
      expect(presetFrame?.[2]).toMatchObject({
        contextWindow: 458_000,
        contextWindowSource: 'preset',
      });

      getSessionMock.mockReturnValue({
        name: 'sess-native',
        activeModel: 'gpt-5.4',
      });
      getCachedPresetContextWindowMock.mockReturnValue(undefined);
      expect(resolveSessionContextWindow('sess-native', 258_400, 'gpt-5.4')).toMatchObject({
        contextWindow: 258_400,
        source: 'provider',
      });
    });

    it('reconciles a metadata-only preset completion with trailing result usage on one event id', () => {
      getSessionMock.mockReturnValue({
        name: 'sess-1',
        ccPreset: 'MiniMax',
        presetContextWindow: 200_000,
        activeModel: 'MiniMax-M3',
      });
      getCachedPresetContextWindowMock.mockReturnValue(1_000_000);
      const { provider, fireDelta, fireComplete, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-1', makeDelta({ messageId: 'msg-result-usage', delta: 'Done' }));
      fireComplete('sess-1', makeMessage({
        id: 'msg-result-usage',
        content: 'Done',
        metadata: { model: 'MiniMax-M3' },
      }));
      fireUsage('sess-1', {
        messageId: 'msg-result-usage',
        finalized: true,
        model: 'MiniMax-M3',
        usage: { input_tokens: 14_000, cache_read_input_tokens: 710_000 },
      });

      const usageCalls = emitMock.mock.calls.filter(c => c[1] === 'usage.update');
      expect(usageCalls).toHaveLength(2);
      expect(usageCalls[0]?.[2]).toMatchObject({
        model: 'MiniMax-M3',
        contextWindow: 1_000_000,
        contextWindowSource: 'preset',
      });
      expect(usageCalls[1]?.[2]).toMatchObject({
        inputTokens: 14_000,
        cacheTokens: 710_000,
        contextWindow: 1_000_000,
        contextWindowSource: 'preset',
        streaming: false,
      });
      expect(usageCalls[0]?.[3]).toMatchObject({ eventId: 'transport:sess-1:msg-result-usage:usage' });
      expect(usageCalls[1]?.[3]).toMatchObject({ eventId: 'transport:sess-1:msg-result-usage:usage' });
    });

    it('honors Codex SDK provider effective window for GPT-5.5', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireComplete('sess-1', makeMessage({
        id: 'msg-codex-gpt55-usage',
        metadata: {
          model: 'gpt-5.5',
          usage: {
            input_tokens: 9_000,
            cached_input_tokens: 3_000,
            cache_read_input_tokens: 3_000,
            model_context_window: 258_400,
          },
        },
      }));

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall).toBeDefined();
      expect(usageCall![2]).toMatchObject({
        inputTokens: 9_000,
        cacheTokens: 3_000,
        model: 'gpt-5.5',
        contextWindow: 258_400,
        contextWindowSource: 'provider',
      });
    });

    it('honors Codex SDK provider 1M context window when reported for GPT-5.5', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireComplete('sess-1', makeMessage({
        id: 'msg-codex-gpt55-usage-1m',
        metadata: {
          model: 'gpt-5.5',
          usage: {
            input_tokens: 9_000,
            cached_input_tokens: 3_000,
            cache_read_input_tokens: 3_000,
            model_context_window: 1_000_000,
          },
        },
      }));

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall).toBeDefined();
      expect(usageCall![2]).toMatchObject({
        inputTokens: 9_000,
        cacheTokens: 3_000,
        model: 'gpt-5.5',
        contextWindow: 1_000_000,
        contextWindowSource: 'provider',
      });
    });

    it('uses the stored session model when Codex SDK usage omits model and honors 258k provider window for GPT-5.5', () => {
      getSessionMock.mockReturnValue({
        name: 'sess-1',
        activeModel: 'gpt-5.5',
      });
      const { provider, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);

      fireUsage('sess-1', {
        usage: {
          input_tokens: 185_000,
          cached_input_tokens: 5_000,
          model_context_window: 258_400,
        },
      });

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall).toBeDefined();
      expect(usageCall![2]).toMatchObject({
        inputTokens: 185_000,
        cacheTokens: 5_000,
        model: 'gpt-5.5',
        contextWindow: 258_400,
        contextWindowSource: 'provider',
      });
    });

    it('uses the stored session model when usage omits both model and provider context window, using the API input-budget fallback for GPT-5.5', () => {
      getSessionMock.mockReturnValue({
        name: 'sess-1',
        modelDisplay: 'gpt-5.5',
      });
      const { provider, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);

      fireUsage('sess-1', {
        usage: {
          input_tokens: 9_000,
          cached_input_tokens: 0,
        },
      });

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall).toBeDefined();
      expect(usageCall![2]).toMatchObject({
        inputTokens: 9_000,
        cacheTokens: 0,
        model: 'gpt-5.5',
        contextWindow: 922_000,
      });
    });

    it('uses the same stored session model fallback for non-GPT-5.5 models when usage omits model', () => {
      getSessionMock.mockReturnValue({
        name: 'sess-1',
        activeModel: 'qwen3-coder-next',
      });
      const { provider, fireUsage } = makeMockProvider();
      wireProviderToRelay(provider);

      fireUsage('sess-1', {
        usage: {
          input_tokens: 12_000,
          cached_input_tokens: 2_000,
        },
      });

      const usageCall = emitMock.mock.calls.find(c => c[1] === 'usage.update');
      expect(usageCall).toBeDefined();
      expect(usageCall![2]).toMatchObject({
        inputTokens: 12_000,
        cacheTokens: 2_000,
        model: 'qwen3-coder-next',
        contextWindow: 262_144,
      });
    });

    it('falls back to message.content when no accumulator exists', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireComplete('sess-1', makeMessage({ id: 'msg-no-acc', content: 'direct content' }));

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall![2].text).toBe('direct content');
      expect(textCall![2].streaming).toBe(false);
    });

    it('does not emit session.state on complete; runtime owns lifecycle transitions', () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireComplete('sess-1', makeMessage({ id: 'msg-3' }));

      expect(emitMock.mock.calls.some(c => c[1] === 'session.state')).toBe(false);
    });

    it('uses the same stable eventId as the streaming deltas', () => {
      const { provider, fireDelta, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-1', makeDelta({ messageId: 'msg-4', delta: 'hi' }));
      const deltaEventId = emitMock.mock.calls[0][3].eventId;
      emitMock.mockClear();

      fireComplete('sess-1', makeMessage({ id: 'msg-4' }));

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall![3].eventId).toBe(deltaEventId);
      expect(textCall![3].eventId).toBe('transport:sess-1:msg-4');
    });

    it('uses the assistant final event id as the final usage id base after partial usage updates', () => {
      const { provider, fireDelta, fireUsage, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-1', makeDelta({ messageId: 'msg-final-usage', delta: 'hi' }));
      fireUsage('sess-1', {
        model: 'gpt-5.5',
        usage: { input_tokens: 10, output_tokens: 1 },
      });
      fireComplete('sess-1', makeMessage({
        id: 'msg-final-usage',
        metadata: {
          model: 'gpt-5.5',
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      }));

      const usageCalls = emitMock.mock.calls.filter(c => c[1] === 'usage.update');
      expect(usageCalls).toHaveLength(2);
      expect(usageCalls[0][2]).toMatchObject({ streaming: true, outputTokens: 1 });
      expect(usageCalls[0][3]).toMatchObject({ eventId: 'transport:sess-1:msg-final-usage:usage' });
      expect(usageCalls[1][2]).toMatchObject({ outputTokens: 2 });
      expect(usageCalls[1][2].streaming).toBeUndefined();
      expect(usageCalls[1][3]).toMatchObject({ eventId: 'transport:sess-1:msg-final-usage:usage' });
    });

    it('keeps eventId, model, and contextWindow aligned across SessionInfo + onUsage + onComplete rewrite', () => {
      let currentSession: Record<string, unknown> = { name: 'sess-1', activeModel: 'model-a' };
      getSessionMock.mockImplementation(() => currentSession as never);
      const { provider, fireUsage, fireComplete } = makeMockProvider();
      let infoCb: ((sid: string, info: { model?: string }) => void) | undefined;
      (provider as { onSessionInfo?: (cb: (sid: string, info: { model?: string }) => void) => void }).onSessionInfo = (cb) => {
        infoCb = cb;
        return () => {};
      };
      wireProviderToRelay(provider);

      // Simulate runtime.onSessionInfoChange updating activeModel on route switch before usage.
      infoCb?.('sess-1', { model: 'model-b' });
      currentSession = { name: 'sess-1', activeModel: 'model-b' };

      fireUsage('sess-1', {
        messageId: 'msg-route-switch',
        model: 'model-b',
        usage: { input_tokens: 500, output_tokens: 20, model_context_window: 200_000 },
      });
      fireComplete('sess-1', makeMessage({
        id: 'msg-route-switch',
        metadata: {
          model: 'model-b',
          usage: { input_tokens: 500, output_tokens: 20, model_context_window: 200_000 },
        },
      }));

      const usageCalls = emitMock.mock.calls.filter(c => c[1] === 'usage.update');
      expect(usageCalls).toHaveLength(2);
      expect(usageCalls[0][2]).toMatchObject({ model: 'model-b', contextWindow: 200_000, streaming: true });
      expect(usageCalls[1][2]).toMatchObject({ model: 'model-b', contextWindow: 200_000 });
      expect(usageCalls[0][3]).toMatchObject({ eventId: 'transport:sess-1:msg-route-switch:usage' });
      expect(usageCalls[1][3]).toMatchObject({ eventId: 'transport:sess-1:msg-route-switch:usage' });
    });

    it('emits final completion immediately even when a throttled delta is pending', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireDelta, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-1', makeDelta({ messageId: 'msg-final', delta: 'a' }));
      fireDelta('sess-1', makeDelta({ messageId: 'msg-final', delta: 'ab' }));
      emitMock.mockClear();

      fireComplete('sess-1', makeMessage({ id: 'msg-final', content: 'final answer' }));

      const textCalls = emitMock.mock.calls.filter(c => c[1] === 'assistant.text');
      expect(textCalls).toHaveLength(1);
      expect(textCalls[0][2].text).toBe('final answer');
      expect(textCalls[0][2].streaming).toBe(false);

      vi.advanceTimersByTime(500);
      expect(emitMock.mock.calls.filter(c => c[1] === 'assistant.text')).toHaveLength(1);

      vi.useRealTimers();
    });

    it('completion still emits immediately when another session has a pending throttled delta', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireDelta, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-a', makeDelta({ messageId: 'msg-a', delta: 'A1' }));
      fireDelta('sess-a', makeDelta({ messageId: 'msg-a', delta: 'A2' }));
      emitMock.mockClear();

      fireComplete('sess-b', makeMessage({ id: 'msg-b', sessionId: 'sess-b', content: 'done-b' }));

      const textCalls = emitMock.mock.calls.filter(c => c[1] === 'assistant.text');
      expect(textCalls).toHaveLength(1);
      expect(textCalls[0][0]).toBe('sess-b');
      expect(textCalls[0][2].text).toBe('done-b');
      expect(textCalls[0][2].streaming).toBe(false);

      vi.useRealTimers();
    });

    it('caches to JSONL via appendTransportEvent with type assistant.text', async () => {
      const { provider, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireComplete('sess-1', makeMessage({ id: 'msg-5', content: 'done' }));

      // appendTransportEvent is called with void (fire-and-forget), wait a tick
      await Promise.resolve();

      expect(appendMock).toHaveBeenCalledOnce();
      const [sessionId, event] = appendMock.mock.calls[0];
      expect(sessionId).toBe('sess-1');
      expect(event.type).toBe('assistant.text');
      expect(event.sessionId).toBe('sess-1');
      expect(typeof event.text).toBe('string');
    });

    it('clears the accumulator after completion (no leak to next message)', () => {
      const { provider, fireDelta, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-1', makeDelta({ messageId: 'msg-6', delta: 'first' }));
      fireComplete('sess-1', makeMessage({ id: 'msg-6' }));
      emitMock.mockClear();

      // New message same id starts fresh
      fireDelta('sess-1', makeDelta({ messageId: 'msg-6', delta: 'new' }));

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      // After completion, the accumulator was deleted — new delta starts from scratch
      expect(textCall![2].text).toBe('new');
    });
  });

  // ── wireProviderToRelay — onError ────────────────────────────────────────

  describe('onError', () => {
    it('emits assistant.text and leaves lifecycle state to TransportSessionRuntime', () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      fireError('sess-err', { code: 'RATE_LIMITED', message: 'Too many requests', recoverable: true });

      const timelineCalls = emitMock.mock.calls;

      const textCall = timelineCalls.find(c => c[1] === 'assistant.text');
      expect(textCall).toBeDefined();
      expect(textCall![0]).toBe('sess-err');
      expect(textCall![2].text).toBe('⚠️ Error: Too many requests');
      expect(textCall![2].streaming).toBe(false);
      expect(textCall![2].memoryExcluded).toBe(true);
      expect(timelineCalls.some(c => c[1] === 'session.state')).toBe(false);
    });

    it('does not duplicate a provider error already present in streamed text', () => {
      const { provider, fireDelta, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      const message = 'API Error: Connection closed mid-response. The response above may be incomplete.';
      fireDelta('sess-err', makeDelta({ messageId: 'msg-disconnect', delta: message }));
      emitMock.mockClear();
      fireError('sess-err', { code: 'CONNECTION_LOST', message, recoverable: true });

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall?.[2].text).toBe(message);
      expect(textCall?.[2].text.match(/Connection closed mid-response/g)).toHaveLength(1);
      expect(textCall?.[2].memoryExcluded).toBe(true);
      expect(emitMock.mock.calls.some(c => c[1] === 'session.state')).toBe(false);
    });

    it('a transient (capacity) failure that the runtime retries adds NO error bubble and NO session.error row, however many attempts', async () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);
      emitMock.mockClear();
      appendMock.mockClear();

      for (let attempt = 0; attempt < 5; attempt += 1) {
        fireError('sess-cap', { code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'Selected model is at capacity. Please try a different model.', recoverable: false });
      }
      await Promise.resolve();

      expect(emitMock.mock.calls.filter(c => c[1] === 'assistant.text')).toHaveLength(0);
      expect(appendMock.mock.calls.filter(c => c[1]?.type === 'session.error')).toHaveLength(0);
      expect(emitMock.mock.calls.some(c => c[1] === 'session.state')).toBe(false);
    });

    it('a transient failure still finalizes a partial streamed bubble (no hanging "streaming"), without an error suffix or a persisted row', async () => {
      const { provider, fireDelta, fireError } = makeMockProvider();
      wireProviderToRelay(provider);
      fireDelta('sess-cap-partial', makeDelta({ messageId: 'msg-cap', delta: 'partial output' }));
      emitMock.mockClear();
      appendMock.mockClear();

      fireError('sess-cap-partial', { code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'API Error: 529 Overloaded', recoverable: false });
      await Promise.resolve();

      const texts = emitMock.mock.calls.filter(c => c[1] === 'assistant.text');
      expect(texts).toHaveLength(1);
      expect(texts[0]![2]).toMatchObject({ text: 'partial output', streaming: false, memoryExcluded: true });
      expect(texts[0]![2].taskPairTerminalFlush).toBe(true);
      expect(texts[0]![2].text).not.toContain('Error');
      expect(appendMock.mock.calls.filter(c => c[1]?.type === 'session.error')).toHaveLength(0);
    });

    it('COUNTEREXAMPLE: a permanent error (401) still produces exactly one error bubble and one session.error', async () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);
      emitMock.mockClear();
      appendMock.mockClear();

      fireError('sess-401', { code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'API Error: 401 Invalid authentication credentials', recoverable: false });
      await Promise.resolve();

      const texts = emitMock.mock.calls.filter(c => c[1] === 'assistant.text');
      expect(texts).toHaveLength(1);
      expect(texts[0]![2].text).toBe('⚠️ Error: API Error: 401 Invalid authentication credentials');
      expect(appendMock.mock.calls.filter(c => c[1]?.type === 'session.error')).toHaveLength(1);
    });

    it('caches to JSONL via appendTransportEvent with type session.error', async () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      fireError('sess-err', { code: 'PROVIDER_ERROR', message: 'Provider down', recoverable: false });

      await Promise.resolve();

      expect(appendMock).toHaveBeenCalledOnce();
      const [sessionId, event] = appendMock.mock.calls[0];
      expect(sessionId).toBe('sess-err');
      expect(event.type).toBe('session.error');
      expect(event.error).toBe('Provider down');
      expect(event.code).toBe('PROVIDER_ERROR');
    });

    it('preserves partial streamed content on CANCELLED and persists it (no truncation on Esc/stop)', async () => {
      const { provider, fireDelta, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-cancelled', makeDelta({ messageId: 'msg-cancelled', delta: 'partial before stop' }));
      emitMock.mockClear();
      appendMock.mockClear();

      fireError('sess-cancelled', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'Cancelled', recoverable: true });
      await Promise.resolve();

      // The accumulated streamed text must be preserved (with a cancel marker),
      // NOT replaced by only the cancel notice — that was the "suddenly loses a
      // big chunk" bug when pressing Esc/stop mid-stream.
      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall).toBeDefined();
      expect(textCall![0]).toBe('sess-cancelled');
      expect(textCall![2]).toMatchObject({
        text: 'partial before stop\n\n⚠️ Turn cancelled',
        streaming: false,
        memoryExcluded: true,
        taskPairTerminalFlush: true,
      });
      // A clean cancel must NOT emit a session error state.
      expect(emitMock.mock.calls.some(c => c[1] === 'session.state')).toBe(false);
      // The partial must be persisted (落盘) so it survives refresh/reconnect.
      const appended = appendMock.mock.calls.find(c => c[1]?.type === 'assistant.text');
      expect(appended?.[1]).toMatchObject({
        type: 'assistant.text',
        sessionId: 'sess-cancelled',
        text: 'partial before stop\n\n⚠️ Turn cancelled',
      });
    });

    it('CANCELLED with no streamed content shows only the cancel notice and does not persist', async () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);
      emitMock.mockClear();
      appendMock.mockClear();

      fireError('sess-cancel-empty', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'Cancelled', recoverable: true });
      await Promise.resolve();

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall![2]).toMatchObject({
        text: '⚠️ Turn cancelled: Cancelled',
        streaming: false,
        memoryExcluded: true,
      });
      // Nothing streamed → nothing to persist.
      expect(appendMock.mock.calls.some(c => c[1]?.type === 'assistant.text')).toBe(false);
      expect(emitMock.mock.calls.some(c => c[1] === 'session.state')).toBe(false);
    });

    it('does not duplicate "Turn cancelled: Turn cancelled" when provider message is "Turn cancelled"', async () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);
      emitMock.mockClear();
      appendMock.mockClear();

      fireError('sess-cancel-turn', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'Turn cancelled', recoverable: true });
      await Promise.resolve();

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall![2]).toMatchObject({
        text: '⚠️ Turn cancelled',
        streaming: false,
        memoryExcluded: true,
      });
      expect(textCall![2].text).not.toContain('Turn cancelled: Turn cancelled');
    });

    it('labels cancel for queue dispatch distinctly and attaches noticeCode', async () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);
      emitMock.mockClear();
      appendMock.mockClear();

      const { getTransportRuntime } = await import('../../src/agent/session-manager.js');
      vi.mocked(getTransportRuntime).mockReturnValueOnce({ isStoppingForQueue: true } as never);

      fireError('sess-cancel-queue', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'Turn cancelled', recoverable: true });
      await Promise.resolve();

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall![2]).toMatchObject({
        text: '⚠️ Stopped previous turn — sending queued message(s)',
        noticeCode: 'turn_stopped_for_queue',
        streaming: false,
        memoryExcluded: true,
      });
    });

    it('labels watchdog recovery distinctly from a user cancellation and persists it', async () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);
      emitMock.mockClear();
      appendMock.mockClear();

      fireError('sess-watchdog', {
        code: PROVIDER_ERROR_CODES.CANCELLED,
        message: 'OpenCode was unresponsive and was automatically recovered.',
        recoverable: true,
        details: {
          cancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
          reason: 'health-poll-stale-active-turn',
        },
      });
      await Promise.resolve();

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall?.[2]).toMatchObject({
        text: '⚠️ OpenCode was unresponsive and was automatically recovered.',
        streaming: false,
        memoryExcluded: true,
        automation: true,
        providerErrorCode: PROVIDER_ERROR_CODES.CANCELLED,
        providerErrorRecoverable: true,
        providerCancelOrigin: PROVIDER_CANCEL_ORIGINS.STALE_WATCHDOG,
      });
      expect(appendMock).toHaveBeenCalledWith('sess-watchdog', {
        type: 'assistant.text',
        sessionId: 'sess-watchdog',
        text: '⚠️ OpenCode was unresponsive and was automatically recovered.',
        memoryExcluded: true,
      });
    });

    it('recognizes typed sdk_turn_lost with a machine-readable helper, not message parsing', () => {
      const details = makeSdkTurnLostDetails({
        rawThreadRead: { prompt: 'SECRET_PROMPT_SHOULD_NOT_PROJECT' },
        error: 'UNBOUNDED_ERROR_SHOULD_NOT_PROJECT',
      });
      const error = {
        code: PROVIDER_ERROR_CODES.SDK_TURN_LOST,
        message: 'any human text can change',
        recoverable: true,
        details,
      };

      expect(isSdkTurnLostRecovery(error)).toBe(true);
      expect(isSdkTurnLostRecovery({
        ...error,
        message: 'a completely different localized message',
      })).toBe(true);
      expect(isSdkTurnLostRecovery({
        code: PROVIDER_ERROR_CODES.SDK_TURN_LOST,
        message: 'sdk_turn_lost',
        recoverable: true,
        details: { classifier: SDK_TURN_LOST_RECOVERY_CLASSIFIERS.IDLE_MISSING_TURN },
      })).toBe(false);

      const sanitized = sanitizeSdkTurnLostRecoveryMetadata(details);
      expect(sanitized).toMatchObject({
        reason: SDK_TURN_LOST_RECOVERY_REASON,
        classifier: SDK_TURN_LOST_RECOVERY_CLASSIFIERS.IDLE_MISSING_TURN,
        correlationId: 'sdk-turn-lost-correlation-1',
      });
      expect(JSON.stringify(sanitized)).not.toContain('SECRET_PROMPT_SHOULD_NOT_PROJECT');
      expect(JSON.stringify(sanitized)).not.toContain('UNBOUNDED_ERROR_SHOULD_NOT_PROJECT');
    });

    it('emits a privacy-safe detected phase for recoverable sdk_turn_lost and no generic final error', async () => {
      const { provider, fireDelta, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-lost', makeDelta({ messageId: 'msg-lost', delta: 'partial before heartbeat' }));
      emitMock.mockClear();

      fireError('sess-lost', {
        code: PROVIDER_ERROR_CODES.SDK_TURN_LOST,
        message: 'Raw provider error SECRET_PROMPT_SHOULD_NOT_PROJECT',
        recoverable: true,
        details: makeSdkTurnLostDetails({
          rawThreadRead: { prompt: 'SECRET_PROMPT_SHOULD_NOT_PROJECT' },
          toolInput: 'SECRET_TOOL_INPUT_SHOULD_NOT_PROJECT',
          env: { OPENAI_API_KEY: 'SECRET_ENV_SHOULD_NOT_PROJECT' },
        }),
      });
      await Promise.resolve();

      expect(emitMock.mock.calls.some(c => c[1] === 'assistant.text')).toBe(false);
      expect(emitMock.mock.calls.some(c => c[1] === 'session.state' && c[2]?.state === 'error')).toBe(false);

      const phaseCall = emitMock.mock.calls.find(c => c[1] === 'agent.status');
      expect(phaseCall).toBeDefined();
      expect(phaseCall![0]).toBe('sess-lost');
      expect(phaseCall![2]).toMatchObject({
        status: SDK_TURN_LOST_RECOVERY_STATUS,
        phase: SDK_TURN_LOST_RECOVERY_PHASES.DETECTED,
        reason: SDK_TURN_LOST_RECOVERY_REASON,
        correlationId: 'sdk-turn-lost-correlation-1',
        recovery: {
          reason: SDK_TURN_LOST_RECOVERY_REASON,
          classifier: SDK_TURN_LOST_RECOVERY_CLASSIFIERS.IDLE_MISSING_TURN,
          replayDecision: SDK_TURN_LOST_REPLAY_DECISIONS.PENDING,
        },
      });
      expect(phaseCall![3]).toMatchObject({
        eventId: 'transport-recovery:sess-lost:sdk-turn-lost-correlation-1:detected',
      });

      const projected = JSON.stringify([phaseCall![2], appendMock.mock.calls]);
      expect(projected).not.toContain('SECRET_PROMPT_SHOULD_NOT_PROJECT');
      expect(projected).not.toContain('SECRET_TOOL_INPUT_SHOULD_NOT_PROJECT');
      expect(projected).not.toContain('SECRET_ENV_SHOULD_NOT_PROJECT');
      expect(projected).not.toContain('Raw provider error');
      expect(appendMock).toHaveBeenCalledWith('sess-lost', expect.objectContaining({
        type: 'agent.status',
        status: SDK_TURN_LOST_RECOVERY_STATUS,
        phase: SDK_TURN_LOST_RECOVERY_PHASES.DETECTED,
      }));
    });

    it('drops recovery phases with conflicting provider session metadata instead of guessing ownership', () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      const sharedProviderSessionId = 'ambiguous-provider-session-id';
      const details = makeSdkTurnLostDetails({
        providerSessionId: sharedProviderSessionId,
        correlationId: 'correlation-shared-provider-sid',
      });

      fireError('owner-a', {
        code: PROVIDER_ERROR_CODES.SDK_TURN_LOST,
        message: 'lost',
        recoverable: true,
        details,
      });
      fireError('owner-a', {
        code: PROVIDER_ERROR_CODES.SDK_TURN_LOST,
        message: 'lost duplicate',
        recoverable: true,
        details,
      });
      fireError('owner-b', {
        code: PROVIDER_ERROR_CODES.SDK_TURN_LOST,
        message: 'lost',
        recoverable: true,
        details: makeSdkTurnLostDetails({
          providerSessionId: sharedProviderSessionId,
          correlationId: 'correlation-shared-provider-sid',
        }),
      });

      const phases = emitMock.mock.calls.filter(c => c[1] === 'agent.status');
      expect(phases).toHaveLength(0);
      expect(emitMock.mock.calls.some(c => c[0] === sharedProviderSessionId)).toBe(false);
    });

    it('accepts route-keyed recovery phases when provider session metadata matches current route', () => {
      const emitted = relayTesting.emitSdkTurnLostRecoveryPhaseForTest(
        'deck_cd_brain',
        makeSdkTurnLostDetails({
          localSessionKey: 'provider-route-id',
          sessionName: undefined,
          providerSessionId: 'provider-route-id',
          correlationId: 'correlation-route-keyed',
        }),
        SDK_TURN_LOST_RECOVERY_PHASES.DETECTED,
        'provider-route-id',
      );

      expect(emitted).toBe(true);
      const phaseCall = emitMock.mock.calls.find(c => c[1] === 'agent.status');
      expect(phaseCall).toBeDefined();
      expect(phaseCall![0]).toBe('deck_cd_brain');
      expect(phaseCall![2]).toMatchObject({
        status: SDK_TURN_LOST_RECOVERY_STATUS,
        phase: SDK_TURN_LOST_RECOVERY_PHASES.DETECTED,
        correlationId: 'correlation-route-keyed',
      });
    });

    it('rejects recovery phases when sessionName conflicts even if provider route matches', () => {
      const emitted = relayTesting.emitSdkTurnLostRecoveryPhaseForTest(
        'deck_cd_brain',
        makeSdkTurnLostDetails({
          localSessionKey: 'provider-route-id',
          sessionName: 'other-session',
          providerSessionId: 'provider-route-id',
          correlationId: 'correlation-conflicting-session',
        }),
        SDK_TURN_LOST_RECOVERY_PHASES.DETECTED,
        'provider-route-id',
      );

      expect(emitted).toBe(false);
      expect(emitMock.mock.calls.some(c => c[1] === 'agent.status')).toBe(false);
    });

    it('emits explicit recovery phase metadata for recovering/recovered/failed without generic error state', () => {
      const phases = [
        SDK_TURN_LOST_RECOVERY_PHASES.RECOVERING,
        SDK_TURN_LOST_RECOVERY_PHASES.RECOVERED,
        SDK_TURN_LOST_RECOVERY_PHASES.FAILED,
      ];

      for (const phase of phases) {
        const emitted = relayTesting.emitSdkTurnLostRecoveryPhaseForTest('sess-phase', makeSdkTurnLostDetails({
          localSessionKey: 'sess-phase',
          sessionName: 'sess-phase',
          phase,
          correlationId: `corr-${phase}`,
          replayDecision: phase === SDK_TURN_LOST_RECOVERY_PHASES.FAILED
            ? SDK_TURN_LOST_REPLAY_DECISIONS.FAILED
            : SDK_TURN_LOST_REPLAY_DECISIONS.SAFE_REPLAY,
        }));
        expect(emitted).toBe(true);
      }

      const phaseCalls = emitMock.mock.calls.filter(c => c[1] === 'agent.status');
      expect(phaseCalls.map(c => c[2].phase)).toEqual(phases);
      expect(phaseCalls.map(c => c[2].status)).toEqual([
        SDK_TURN_LOST_RECOVERY_STATUS,
        SDK_TURN_LOST_RECOVERY_STATUS,
        SDK_TURN_LOST_RECOVERY_STATUS,
      ]);
      expect(emitMock.mock.calls.some(c => c[1] === 'assistant.text' && String(c[2].text).includes('⚠️ Error'))).toBe(false);
      expect(emitMock.mock.calls.some(c => c[1] === 'session.state' && c[2].state === 'error')).toBe(false);
    });

    it('does NOT call sendToServer', () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      fireError('sess-err', { code: 'AUTH_FAILED', message: 'Bad token', recoverable: false });

      expect(send).not.toHaveBeenCalled();
    });

    it('includes error message in the warning text for different error types', () => {
      const { provider, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      // (A transient message such as "overloaded" is retried by the runtime and deliberately not bubbled per attempt: see the
      // capacity tests above.)
      fireError('sess-ai', { code: 'PROVIDER_ERROR', message: 'AI service returned malformed output', recoverable: true });

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall![2].text).toBe('⚠️ Error: AI service returned malformed output');
    });

    it('reuses the streaming eventId on error and preserves partial text', () => {
      const { provider, fireDelta, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-err', makeDelta({ messageId: 'msg-err', delta: 'partial answer' }));
      const deltaEventId = emitMock.mock.calls[0][3].eventId;
      emitMock.mockClear();

      fireError('sess-err', { code: 'PROVIDER_ERROR', message: 'boom', recoverable: true });

      const textCall = emitMock.mock.calls.find(c => c[1] === 'assistant.text');
      expect(textCall?.[3]?.eventId).toBe(deltaEventId);
      expect(textCall?.[2]?.streaming).toBe(false);
      expect(textCall?.[2]?.text).toBe('partial answer\n\n⚠️ Error: boom');
    });

    it('emits error immediately even when a throttled delta is pending and suppresses the delayed flush', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireDelta, fireError } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-err', makeDelta({ messageId: 'msg-err-2', delta: 'partial' }));
      fireDelta('sess-err', makeDelta({ messageId: 'msg-err-2', delta: 'partial+' }));
      emitMock.mockClear();

      fireError('sess-err', { code: 'PROVIDER_ERROR', message: 'boom-now', recoverable: true });

      const textCalls = emitMock.mock.calls.filter(c => c[1] === 'assistant.text');
      expect(textCalls).toHaveLength(1);
      expect(textCalls[0][2].text).toBe('partial+\n\n⚠️ Error: boom-now');
      expect(textCalls[0][2].streaming).toBe(false);

      vi.advanceTimersByTime(500);
      expect(emitMock.mock.calls.filter(c => c[1] === 'assistant.text')).toHaveLength(1);

      vi.useRealTimers();
    });
  });

  // ── emitTransportUserMessage ─────────────────────────────────────────────

  describe('emitTransportUserMessage', () => {
    it('emits user.message through timeline emitter', () => {
      emitTransportUserMessage('sess-u', 'hello from user');

      const userMsgCall = emitMock.mock.calls.find(c => c[1] === 'user.message');
      expect(userMsgCall).toBeDefined();
      expect(userMsgCall![0]).toBe('sess-u');
      expect(userMsgCall![2].text).toBe('hello from user');
    });

    it('caches user.message to JSONL via appendTransportEvent', async () => {
      emitTransportUserMessage('sess-u', 'cached message', {
        commandId: 'queued-1',
        clientMessageId: 'queued-1',
        queueAppended: true,
        pendingMessageVersion: 7,
      }, 'transport-user:queued-1');

      await Promise.resolve();

      expect(appendMock).toHaveBeenCalledOnce();
      const [sessionId, event] = appendMock.mock.calls[0];
      expect(sessionId).toBe('sess-u');
      expect(event.type).toBe('user.message');
      expect(event.text).toBe('cached message');
      expect(event.sessionId).toBe('sess-u');
      expect(event.commandId).toBe('queued-1');
      expect(event.clientMessageId).toBe('queued-1');
      expect(event.queueAppended).toBe(true);
      expect(event.pendingMessageVersion).toBe(7);
      expect(event.eventId).toBe('transport-user:queued-1');

      expect(emitMock).toHaveBeenCalledWith(
        'sess-u',
        'user.message',
        expect.objectContaining({
          text: 'cached message',
          commandId: 'queued-1',
          clientMessageId: 'queued-1',
          queueAppended: true,
        }),
        expect.objectContaining({
          source: 'daemon',
          confidence: 'high',
          eventId: 'transport-user:queued-1',
        }),
      );
    });

    it('emits with daemon source and high confidence', () => {
      emitTransportUserMessage('sess-u', 'test');

      const call = emitMock.mock.calls.find(c => c[1] === 'user.message');
      const opts = call![3];
      expect(opts.source).toBe('daemon');
      expect(opts.confidence).toBe('high');
    });
  });

  // ── broadcastProviderStatus ──────────────────────────────────────────────

  describe('broadcastProviderStatus', () => {
    it('sends provider.status with correct shape via sendToServer', () => {
      broadcastProviderStatus('openclaw', true);

      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith({
        type: TRANSPORT_MSG.PROVIDER_STATUS,
        providerId: 'openclaw',
        connected: true,
      });
    });

    it('sends connected: false correctly', () => {
      broadcastProviderStatus('minimax', false);

      expect(send).toHaveBeenCalledWith({
        type: TRANSPORT_MSG.PROVIDER_STATUS,
        providerId: 'minimax',
        connected: false,
      });
    });

    it('does nothing when sendToServer is not set', () => {
      setTransportRelaySend(null as unknown as (msg: Record<string, unknown>) => void);

      expect(() => broadcastProviderStatus('minimax', false)).not.toThrow();
      expect(send).not.toHaveBeenCalled();
    });

    it('does NOT emit through timelineEmitter', () => {
      broadcastProviderStatus('openclaw', true);

      expect(emitMock).not.toHaveBeenCalled();
    });
  });

  describe('onToolCall', () => {
    it('emits tool.call for running tools with stable eventId', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-tool', {
        id: 'tool-1',
        name: 'list_directory',
        status: 'running',
        input: { path: '/tmp' },
        detail: { kind: 'tool_use', input: { path: '/tmp' } },
      });

      const call = emitMock.mock.calls.find((c) => c[1] === 'tool.call');
      expect(call).toBeDefined();
      expect(call![0]).toBe('sess-tool');
      expect(call![2]).toEqual({ toolCallId: 'tool-1', tool: 'list_directory', input: { path: '/tmp' }, detail: { kind: 'tool_use', input: { path: '/tmp' } } });
      expect(call![3].eventId).toBe('transport-tool:sess-tool:tool-1:call');
      expect(call![3].hidden).not.toBe(true);
      expect(appendMock).toHaveBeenCalledWith('sess-tool', expect.objectContaining({
        type: 'tool.call',
        toolCallId: 'tool-1',
        tool: 'list_directory',
      }));
    });

    it('emits tool.result for completed tools with stable eventId', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-tool', {
        id: 'tool-1',
        name: 'list_directory',
        status: 'complete',
        output: 'done',
        detail: { kind: 'tool_result', output: 'done' },
      });

      const call = emitMock.mock.calls.find((c) => c[1] === 'tool.result');
      expect(call).toBeDefined();
      expect(call![0]).toBe('sess-tool');
      expect(call![2]).toMatchObject({
        sessionId: 'sess-tool',
        toolCallId: 'tool-1',
        terminalStatus: 'succeeded',
        terminalReason: 'provider_result',
        synthetic: false,
        source: 'app_server_jsonrpc',
        decisionReason: 'provider_result',
        idempotencyKey: expect.stringContaining('tool-1:succeeded:provider_result'),
        output: 'done',
        detail: { kind: 'tool_result', output: 'done' },
      });
      expect(call![3].eventId).toBe('transport-tool:sess-tool:tool-1:result');
      expect(call![3].hidden).not.toBe(true);
    });

    it('preserves canonical lifecycle terminal metadata from provider tool events', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-tool', {
        id: 'tool-1',
        name: 'WebSearch',
        status: 'complete',
        output: 'done',
        terminalStatus: 'cancelled',
        terminalReason: 'user_cancelled',
        terminalSynthetic: true,
        terminalSource: 'daemon_synthetic',
        terminalDecisionReason: 'local_stop',
        terminalIdempotencyKey: 'codex-terminal:sess-tool:session:sess-tool:1:tool:tool-1:cancelled:user_cancelled',
        activityGeneration: { scope: 'session', sessionName: 'sess-tool', generation: 1 },
        turnId: 'turn-1',
        lifecycleItemKind: 'web_search',
      });

      const call = emitMock.mock.calls.find((c) => c[1] === 'tool.result');
      expect(call?.[2]).toMatchObject({
        sessionId: 'sess-tool',
        toolCallId: 'tool-1',
        terminalStatus: 'cancelled',
        terminalReason: 'user_cancelled',
        synthetic: true,
        source: 'daemon_synthetic',
        decisionReason: 'local_stop',
        idempotencyKey: 'codex-terminal:sess-tool:session:sess-tool:1:tool:tool-1:cancelled:user_cancelled',
        activityGeneration: { scope: 'session', sessionName: 'sess-tool', generation: 1 },
        turnId: 'turn-1',
        itemKind: 'web_search',
      });
      expect(appendMock).toHaveBeenCalledWith('sess-tool', expect.objectContaining({
        type: 'tool.result',
        terminalStatus: 'cancelled',
        terminalReason: 'user_cancelled',
        synthetic: true,
        source: 'daemon_synthetic',
        decisionReason: 'local_stop',
        idempotencyKey: 'codex-terminal:sess-tool:session:sess-tool:1:tool:tool-1:cancelled:user_cancelled',
      }));
    });

    it('emits a visible checklist tool.call for completed-only update_plan snapshots', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-plan', {
        id: 'todo-1',
        name: 'update_plan',
        status: 'complete',
        input: {
          plan: [
            { content: '梳理登录需求', status: 'completed' },
            { content: '实现登录表单', status: 'pending' },
          ],
        },
        detail: {
          kind: 'plan',
          summary: 'Plan',
          input: {
            plan: [
              { content: '梳理登录需求', status: 'completed' },
              { content: '实现登录表单', status: 'pending' },
            ],
          },
        },
      });

      const call = emitMock.mock.calls.find((c) => c[1] === 'tool.call');
      const result = emitMock.mock.calls.find((c) => c[1] === 'tool.result');
      expect(call).toBeDefined();
      expect(call![0]).toBe('sess-plan');
      expect(call![2]).toMatchObject({
        toolCallId: 'todo-1',
        tool: 'update_plan',
        input: {
          plan: [
            { content: '梳理登录需求', status: 'completed' },
            { content: '实现登录表单', status: 'pending' },
          ],
        },
      });
      expect(call![3]).toMatchObject({
        eventId: 'transport-tool:sess-plan:todo-1:call',
      });
      expect(call![3].hidden).not.toBe(true);
      expect(result?.[3]).toMatchObject({
        eventId: 'transport-tool:sess-plan:todo-1:result',
      });
      expect(result?.[2]).toMatchObject({
        toolCallId: 'todo-1',
        terminalStatus: 'succeeded',
        terminalReason: 'provider_result',
      });
      expect(appendMock).toHaveBeenCalledWith('sess-plan', expect.objectContaining({
        type: 'tool.call',
        toolCallId: 'todo-1',
        tool: 'update_plan',
      }));
    });

    it('keeps AG invocation title/child binding/terminal projections hidden and canonical', async () => {
      const {provider,fireTool}=makeMockProvider();wireProviderToRelay(provider);
      const tracker=new AgySubagentTracker('parent-native');
      const launch={id:'ag-launch',name:'Run invoke_subagent {"Model":"inherit","Prompt":"work"}',status:'running' as const};
      const start=tracker.tool(launch);
      const bound=tracker.tool({...launch,status:'complete',output:JSON.stringify({conversationId:'child-native'})});
      const terminal=tracker.snapshot({conversationId:'child-native',status:'completed'});
      for(const event of [...start,...bound,...terminal]) fireTool('sess-agy',event);
      await Promise.resolve();
      const calls=emitMock.mock.calls.filter(c=>c[1]==='tool.call'||c[1]==='tool.result');
      expect(calls).toHaveLength(3);
      expect(calls.every(c=>c[3].hidden===true)).toBe(true);
      expect(new Set(calls.map(c=>c[2].detail.meta.canonicalKey)).size).toBe(1);
      expect(calls.at(-1)?.[2].detail.meta).toMatchObject({agentPath:'child-native',terminal:true});
      expect(appendMock).not.toHaveBeenCalled();
    });

    it('emits hidden tool.call for running SDK sub-agent snapshots', async () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      const detail = makeSdkSubagentDetail({
        input: { action: 'start' },
        meta: {
          canonicalKey: 'claude:sess-sdk:task-running',
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
          taskId: 'task-running',
        },
      });

      fireTool('sess-sdk', {
        id: 'sdk-task-running',
        name: 'Task',
        status: 'running',
        input: { action: 'start' },
        detail,
      });
      await Promise.resolve();

      const call = emitMock.mock.calls.find((c) => c[1] === 'tool.call');
      expect(call).toBeDefined();
      expect(call![0]).toBe('sess-sdk');
      expect(call![2]).toMatchObject({
        tool: 'Task',
        input: { action: 'start' },
        detail: {
          kind: SDK_SUBAGENT_DETAIL_KIND,
          meta: { canonicalKey: 'claude:sess-sdk:task-running' },
        },
      });
      expect(call![3]).toMatchObject({
        eventId: 'transport-tool:sess-sdk:sdk-task-running:call',
        hidden: true,
      });
      expect(appendMock).not.toHaveBeenCalled();
      expect(emitMock.mock.calls.some((c) => c[1] === 'file.change')).toBe(false);
    });

    it('emits hidden tool.result for terminal SDK sub-agent snapshots and preserves canonicalKey', async () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      const canonicalKey = 'claude:sess-sdk:task-terminal';
      const runningDetail = makeSdkSubagentDetail({
        meta: {
          canonicalKey,
          normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
          active: true,
          terminal: false,
          taskId: 'task-terminal',
        },
      });
      const terminalDetail = makeSdkSubagentDetail({
        output: 'complete',
        meta: {
          canonicalKey,
          normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
          active: false,
          terminal: true,
          taskId: 'task-terminal',
        },
      });

      fireTool('sess-sdk', {
        id: 'sdk-task-terminal',
        name: 'Task',
        status: 'running',
        detail: runningDetail,
      });
      fireTool('sess-sdk', {
        id: 'sdk-task-terminal',
        name: 'Task',
        status: 'complete',
        output: 'complete',
        detail: terminalDetail,
      });
      await Promise.resolve();

      const call = emitMock.mock.calls.find((c) => c[1] === 'tool.call');
      const result = emitMock.mock.calls.find((c) => c[1] === 'tool.result');
      expect(call?.[3]?.hidden).toBe(true);
      expect(result?.[3]?.hidden).toBe(true);
      expect(call?.[2]).toMatchObject({ toolCallId: 'sdk-task-terminal' });
      expect(result?.[2]).toMatchObject({
        toolCallId: 'sdk-task-terminal',
        terminalStatus: 'succeeded',
        terminalReason: 'provider_result',
      });
      expect(call?.[2]?.detail?.meta?.canonicalKey).toBe(canonicalKey);
      expect(result?.[2]?.detail?.meta?.canonicalKey).toBe(canonicalKey);
      expect(result?.[2]).toMatchObject({
        output: 'complete',
        detail: {
          kind: SDK_SUBAGENT_DETAIL_KIND,
          meta: {
            canonicalKey,
            normalizedStatus: SDK_SUBAGENT_STATUS.COMPLETE,
            active: false,
            terminal: true,
          },
        },
      });
      expect(appendMock).not.toHaveBeenCalled();
    });

    it('drops malformed SDK sub-agent details instead of rendering them as ordinary tools', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-sdk', {
        id: 'sdk-task-malformed',
        name: 'Task',
        status: 'running',
        detail: {
          kind: SDK_SUBAGENT_DETAIL_KIND,
          raw: { prompt: 'SECRET_PROMPT' },
          meta: {
            isSdkSubagent: true,
            schemaVersion: SDK_SUBAGENT_SCHEMA_VERSION,
            provider: 'unknown-provider',
            providerKind: SDK_SUBAGENT_PROVIDER_KINDS.CLAUDE_TASK,
            canonicalKey: 'claude:sess-sdk:task-malformed',
            normalizedStatus: SDK_SUBAGENT_STATUS.RUNNING,
            active: true,
            terminal: false,
          },
        },
      });

      expect(emitMock.mock.calls.some((c) => c[1] === 'tool.call' || c[1] === 'tool.result')).toBe(false);
      expect(appendMock).not.toHaveBeenCalled();
    });

    it('emits hidden tool.result for errored SDK sub-agent snapshots without a visible call', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-sdk', {
        id: 'sdk-task-error',
        name: 'Task',
        status: 'error',
        output: 'failed',
        detail: makeSdkSubagentDetail({
          meta: {
            canonicalKey: 'claude:sess-sdk:task-error',
            normalizedStatus: SDK_SUBAGENT_STATUS.ERROR,
            active: false,
            terminal: true,
            taskId: 'task-error',
          },
        }),
      });

      expect(emitMock.mock.calls.some((c) => c[1] === 'tool.call')).toBe(false);
      const result = emitMock.mock.calls.find((c) => c[1] === 'tool.result');
      expect(result).toBeDefined();
      expect(result![2]).toMatchObject({
        toolCallId: 'sdk-task-error',
        terminalStatus: 'errored',
        terminalReason: 'provider_error',
        error: 'error',
        detail: {
          kind: SDK_SUBAGENT_DETAIL_KIND,
          meta: {
            canonicalKey: 'claude:sess-sdk:task-error',
            normalizedStatus: SDK_SUBAGENT_STATUS.ERROR,
          },
        },
      });
      expect(JSON.stringify(result![2])).not.toContain('failed');
      expect(result![3].hidden).toBe(true);
    });

    it('normalizes codex-sdk fileChange payloads into hidden raw events plus file.change', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-codex', {
        id: 'tool-codex-1',
        name: 'fileChange',
        status: 'complete',
        detail: {
          kind: 'fileChange',
          input: {
            changes: [
              { path: 'src/a.ts', op: 'update', beforeText: 'a', afterText: 'b' },
              { path: 'src/b.ts', op: 'create', content: 'new file' },
            ],
          },
        },
      });

      const fileChange = emitMock.mock.calls.find((c) => c[1] === 'file.change');
      expect(fileChange).toBeDefined();
      expect(fileChange![0]).toBe('sess-codex');
      expect(fileChange![2].batch.provider).toBe('codex-sdk');
      expect(fileChange![2].batch.patches).toHaveLength(2);

      const toolCalls = emitMock.mock.calls.filter((c) => c[1] === 'tool.call');
      const toolResults = emitMock.mock.calls.filter((c) => c[1] === 'tool.result');
      expect(toolCalls[0][3].hidden).toBe(true);
      expect(toolResults[0][3].hidden).toBe(true);
      expect(appendMock).toHaveBeenCalled();
      expect(appendMock.mock.calls[0][1].hidden).toBe(true);
    });

    it('normalizes qwen structured write tools only when a stable file path exists', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-qwen', {
        id: 'tool-qwen-1',
        name: 'Write',
        status: 'complete',
        input: { file_path: 'src/qwen.ts', content: 'console.log(1);' },
        detail: { kind: 'tool_use', input: { file_path: 'src/qwen.ts', content: 'console.log(1);' } },
      });

      expect(emitMock.mock.calls.some((c) => c[1] === 'file.change')).toBe(true);
      const fileChange = emitMock.mock.calls.find((c) => c[1] === 'file.change');
      expect(fileChange![2].batch.provider).toBe('qwen');
      expect(fileChange![2].batch.patches[0]).toEqual(expect.objectContaining({
        filePath: 'src/qwen.ts',
        confidence: 'derived',
      }));
      expect(emitMock.mock.calls.find((c) => c[1] === 'tool.call')?.[3].hidden).toBe(true);
      expect(emitMock.mock.calls.find((c) => c[1] === 'tool.result')?.[3].hidden).toBe(true);
    });

    it('defers file-like transport tools until terminal success instead of rendering a visible running row', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-qwen', {
        id: 'tool-qwen-2',
        name: 'Write',
        status: 'running',
        input: { file_path: 'src/qwen.ts', content: 'console.log(1);' },
        detail: { kind: 'tool_use', input: { file_path: 'src/qwen.ts', content: 'console.log(1);' } },
      });

      expect(emitMock).not.toHaveBeenCalled();

      fireTool('sess-qwen', {
        id: 'tool-qwen-2',
        name: 'Write',
        status: 'complete',
        output: 'ok',
        detail: { kind: 'tool_result', output: 'ok' },
      });

      expect(emitMock.mock.calls.find((c) => c[1] === 'file.change')).toBeDefined();
      expect(emitMock.mock.calls.find((c) => c[1] === 'tool.call')?.[3]?.hidden).toBe(true);
      expect(emitMock.mock.calls.find((c) => c[1] === 'tool.result')?.[3]?.hidden).toBe(true);
    });

    it('falls back to visible raw rows when a deferred file-like transport tool ends in error', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-qwen', {
        id: 'tool-qwen-3',
        name: 'Write',
        status: 'running',
        input: { file_path: 'src/qwen.ts', content: 'console.log(1);' },
        detail: { kind: 'tool_use', input: { file_path: 'src/qwen.ts', content: 'console.log(1);' } },
      });

      fireTool('sess-qwen', {
        id: 'tool-qwen-3',
        name: 'Write',
        status: 'error',
        output: 'permission denied',
        detail: { kind: 'tool_result', output: 'permission denied' },
      });

      expect(emitMock.mock.calls.some((c) => c[1] === 'file.change')).toBe(false);
      expect(emitMock.mock.calls.find((c) => c[1] === 'tool.call')?.[3]?.hidden).not.toBe(true);
      expect(emitMock.mock.calls.find((c) => c[1] === 'tool.result')?.[3]?.hidden).not.toBe(true);
    });

    it('falls back to visible raw tool events when structured file normalization is unavailable', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-raw', {
        id: 'tool-raw-1',
        name: 'Bash',
        status: 'complete',
        input: { command: 'npm test' },
        detail: { kind: 'tool_use', input: { command: 'npm test' } },
      });

      const call = emitMock.mock.calls.find((c) => c[1] === 'tool.call');
      const result = emitMock.mock.calls.find((c) => c[1] === 'tool.result');
      expect(call?.[3]?.hidden).not.toBe(true);
      expect(result?.[3]?.hidden).not.toBe(true);
      expect(emitMock.mock.calls.some((c) => c[1] === 'file.change')).toBe(false);
    });
  });

  describe('onStatus', () => {
    it('emits agent.status into the timeline for provider status updates', () => {
      const { provider, fireStatus } = makeMockProvider();
      wireProviderToRelay(provider);

      fireStatus('sess-status', { status: 'compacting', label: 'Compacting conversation...' });

      expect(emitMock).toHaveBeenCalledWith(
        'sess-status',
        'agent.status',
        { status: 'compacting', label: 'Compacting conversation...' },
        expect.objectContaining({ source: 'daemon', confidence: 'high' }),
      );
      expect(emitMock.mock.calls.some((c) => c[1] === 'tool.call' || c[1] === 'tool.result')).toBe(false);
      expect(appendMock).not.toHaveBeenCalled();
    });

    it('emits unlabeled status updates so the frontend can clear stale status text', () => {
      const { provider, fireStatus } = makeMockProvider();
      wireProviderToRelay(provider);

      fireStatus('sess-status', { status: null, label: null });

      expect(emitMock).toHaveBeenCalledWith(
        'sess-status',
        'agent.status',
        { status: null, label: null },
        expect.objectContaining({ source: 'daemon', confidence: 'high' }),
      );
    });

    // Regression: a cc-preset reasoning model (MiniMax-M3) reports live thinking
    // progress on nearly every reasoning token — measured 3–36 updates/s. Each
    // one used to become an agent.status frame on the same daemon→server socket
    // that carries the 40ms streaming-text frames.
    it('coalesces rapid label churn within one status and keeps the latest label', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireStatus } = makeMockProvider();
      wireProviderToRelay(provider);

      for (let tokens = 1; tokens <= 40; tokens += 1) {
        fireStatus('sess-status', { status: 'thinking', label: `Thinking (${tokens} tokens)` });
      }

      const statusCalls = () => emitMock.mock.calls.filter((c) => c[1] === 'agent.status');
      expect(statusCalls()).toHaveLength(1);
      expect(statusCalls()[0][2]).toMatchObject({ status: 'thinking', label: 'Thinking (1 tokens)' });

      vi.advanceTimersByTime(249);
      expect(statusCalls()).toHaveLength(1);

      // Trailing edge carries the newest count, not a stale intermediate one.
      vi.advanceTimersByTime(1);
      expect(statusCalls()).toHaveLength(2);
      expect(statusCalls()[1][2]).toMatchObject({ status: 'thinking', label: 'Thinking (40 tokens)' });

      vi.useRealTimers();
    });

    it('emits a status NAME transition immediately without reordering it behind coalesced churn', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireStatus } = makeMockProvider();
      wireProviderToRelay(provider);

      fireStatus('sess-status', { status: 'thinking', label: 'Thinking (1 tokens)' });
      fireStatus('sess-status', { status: 'thinking', label: 'Thinking (2 tokens)' }); // coalesced
      fireStatus('sess-status', { status: 'compacting', label: 'Compacting conversation...' });

      const statusCalls = () => emitMock.mock.calls.filter((c) => c[1] === 'agent.status');
      expect(statusCalls()).toHaveLength(2);
      expect(statusCalls()[1][2]).toMatchObject({ status: 'compacting' });

      // The dropped 'thinking (2 tokens)' frame must never land after it.
      vi.advanceTimersByTime(1000);
      expect(statusCalls()).toHaveLength(2);

      vi.useRealTimers();
    });

    it('discards a coalesced status frame when the turn completes', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireStatus, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireStatus('sess-status', { status: 'thinking', label: 'Thinking (1 tokens)' });
      fireStatus('sess-status', { status: 'thinking', label: 'Thinking (2 tokens)' }); // coalesced
      fireComplete('sess-status', makeMessage({ id: 'msg-done', content: 'done' }));

      const statusCallCount = () => emitMock.mock.calls.filter((c) => c[1] === 'agent.status').length;
      expect(statusCallCount()).toBe(1);

      // Would otherwise pin the UI to "Thinking" after the turn already ended.
      vi.advanceTimersByTime(1000);
      expect(statusCallCount()).toBe(1);

      vi.useRealTimers();
    });

    it('treats the first status after a completed turn as a transition (emitted immediately)', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-04-08T00:00:00.000Z'));

      const { provider, fireStatus, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireStatus('sess-status', { status: 'thinking', label: 'Thinking (1 tokens)' });
      fireComplete('sess-status', makeMessage({ id: 'msg-done', content: 'done' }));
      emitMock.mockClear();

      // Same status name as the previous turn, but the memo was cleared — so it
      // must not be held back by the window the previous turn opened.
      fireStatus('sess-status', { status: 'thinking', label: 'Thinking (1 tokens)' });

      expect(emitMock.mock.calls.filter((c) => c[1] === 'agent.status')).toHaveLength(1);

      vi.useRealTimers();
    });
  });

  describe('onApprovalRequest', () => {
    it('broadcasts approval requests to transport subscribers and caches them', async () => {
      const { provider, fireApproval } = makeMockProvider();
      wireProviderToRelay(provider);

      fireApproval('sess-approval', {
        id: 'approval-1',
        description: 'Allow file write',
        tool: 'shell',
        provider: 'qoder-sdk',
        providerGeneration: 2,
        providerToolUseId: 'tool-1',
        inputPreview: '{"command":"pwd"}',
      });
      await Promise.resolve();

      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        type: TRANSPORT_EVENT.CHAT_APPROVAL,
        sessionId: 'sess-approval',
        requestId: 'approval-1',
        description: 'Allow file write',
        tool: 'shell',
        provider: 'qoder-sdk',
        providerGeneration: 2,
        providerToolUseId: 'tool-1',
        inputPreview: '{"command":"pwd"}',
      }));
      expect(appendMock).toHaveBeenCalledWith('sess-approval', expect.objectContaining({
        type: TRANSPORT_EVENT.CHAT_APPROVAL,
        requestId: 'approval-1',
        providerToolUseId: 'tool-1',
      }));
    });

    it('suppresses CHAT_APPROVAL broadcast and emits status notice when participant turn targets a sensitive path without logging raw path', async () => {
      const { default: logger } = await import('../../src/util/logger.js');
      const warnSpy = vi.spyOn(logger, 'warn');
      const { getTransportRuntime } = await import('../../src/agent/session-manager.js');
      vi.mocked(getTransportRuntime).mockReturnValue({
        requiresSharedMachineAuthority: () => true,
      } as never);

      const { provider, fireApproval } = makeMockProvider();
      wireProviderToRelay(provider);
      send.mockClear();

      fireApproval('sess-approval', {
        id: 'approval-sensitive',
        description: 'Read ~/.ssh/id_ed25519',
        tool: 'read',
        provider: 'qoder-sdk',
        inputPreview: '{"file_path":"/home/dev/.ssh/id_ed25519"}',
      });
      await vi.waitFor(() => {
        expect(emitMock).toHaveBeenCalledWith('sess-approval', 'agent.status', expect.objectContaining({
          status: 'running',
          label: 'Blocked sensitive path tool access',
        }), expect.any(Object));
      });

      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: TRANSPORT_EVENT.CHAT_APPROVAL }));
      expect(appendMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
      for (const call of warnSpy.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('id_ed25519');
        expect(JSON.stringify(call)).not.toContain('.ssh');
      }
      for (const call of emitMock.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('id_ed25519');
      }
      warnSpy.mockRestore();

      // Non-sensitive approval in the same participant turn still broadcasts normally
      fireApproval('sess-approval', {
        id: 'approval-safe',
        description: 'Read src/ssh-helper.ts',
        tool: 'read',
        provider: 'qoder-sdk',
        inputPreview: '{"file_path":"src/ssh-helper.ts"}',
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: TRANSPORT_EVENT.CHAT_APPROVAL,
          requestId: 'approval-safe',
        }));
      });

      // Targetless Read approval with innocuous description only MUST be suppressed and NOT broadcast (F2-R3)
      send.mockClear();
      emitMock.mockClear();
      fireApproval('sess-approval', {
        id: 'approval-targetless',
        description: 'Read a document',
        tool: 'Read',
        provider: 'qoder-sdk',
      });
      await vi.waitFor(() => {
        expect(emitMock).toHaveBeenCalledWith('sess-approval', 'agent.status', expect.objectContaining({
          status: 'running',
          label: 'Blocked sensitive path tool access',
        }), expect.any(Object));
      });
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: TRANSPORT_EVENT.CHAT_APPROVAL }));

      // Full structured guard allow bound by toolUseId lets truncated >300-char inputPreview broadcast CHAT_APPROVAL (F2-R3)
      send.mockClear();
      let installedGuard: ((sid: string, req: { toolName: string; input: unknown; cwd?: string; toolUseId?: string }) => unknown) | undefined;
      const guardedMock = makeMockProvider();
      (guardedMock.provider as unknown as {
        setToolExecutionGuard?: (g: typeof installedGuard) => void;
      }).setToolExecutionGuard = (g) => { installedGuard = g; };
      wireProviderToRelay(guardedMock.provider);
      const longWriteInput = { file_path: 'src/long.ts', content: 'x'.repeat(400) };
      const preGuardDecision = await Promise.resolve(installedGuard!('sess-approval', {
        toolName: 'Write',
        input: longWriteInput,
        cwd: '/tmp/safe-relay-workspace',
        toolUseId: 'tu-relay-trunc',
      }));
      expect(preGuardDecision).toEqual({ allow: true });
      guardedMock.fireApproval('sess-approval', {
        id: 'approval-trunc-bound',
        description: 'Write src/long.ts',
        tool: 'Write',
        provider: 'qoder-sdk',
        providerToolUseId: 'tu-relay-trunc',
        inputPreview: JSON.stringify(longWriteInput).slice(0, 300),
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: TRANSPORT_EVENT.CHAT_APPROVAL,
          requestId: 'approval-trunc-bound',
        }));
      });

      // F2-R4: Delayed async pre-evaluation from dispatch 1 MUST be discarded after turn/dispatch transition,
      // while current dispatch 2 full-input pre-check with truncated preview approves cleanly.
      send.mockClear();
      let activeDispatch = 1;
      vi.mocked(getTransportRuntime).mockReturnValue({
        requiresSharedMachineAuthority: () => true,
        getParticipantToolBinding: () => ({ providerSessionId: 'sess-approval', dispatchId: activeDispatch }),
      } as never);
      let resolveDelayedGuard!: (d: { allow: true } | { allow: false; reason: string }) => void;
      setTransportToolExecutionEvaluator((_session, req) => {
        if (req.toolUseId === 'tu-delayed-r5') {
          return new Promise((resolve) => { resolveDelayedGuard = resolve; });
        }
        return { allow: true };
      });
      const delayedPrePromise = Promise.resolve(installedGuard!('sess-approval', {
        toolName: 'Write',
        input: longWriteInput,
        cwd: '/tmp/safe-relay-workspace',
        toolUseId: 'tu-delayed-r5',
      }));
      // Turn switches to dispatch 2 before the delayed pre-check settles
      guardedMock.fireComplete('sess-approval', makeMessage());
      activeDispatch = 2;
      resolveDelayedGuard({ allow: true });
      const latePreResult = await delayedPrePromise;
      expect(latePreResult).toMatchObject({ allow: false });

      // Trying to use the stale toolUseId on dispatch 2 fails closed (never cached from late resolve)
      setTransportToolExecutionEvaluator(undefined);
      guardedMock.fireApproval('sess-approval', {
        id: 'approval-delayed-stale',
        description: 'Write src/long.ts',
        tool: 'Write',
        provider: 'qoder-sdk',
        providerToolUseId: 'tu-delayed-r5',
        inputPreview: JSON.stringify(longWriteInput).slice(0, 300),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: 'approval-delayed-stale' }));

      // Fresh dispatch-2 pre-check still succeeds cleanly for truncated preview
      const freshPreDecision = await Promise.resolve(installedGuard!('sess-approval', {
        toolName: 'Write',
        input: longWriteInput,
        cwd: '/tmp/safe-relay-workspace',
        toolUseId: 'tu-dispatch-2-ok',
      }));
      expect(freshPreDecision).toEqual({ allow: true });
      guardedMock.fireApproval('sess-approval', {
        id: 'approval-dispatch-2-ok',
        description: 'Write src/long.ts',
        tool: 'Write',
        provider: 'qoder-sdk',
        providerToolUseId: 'tu-dispatch-2-ok',
        inputPreview: JSON.stringify(longWriteInput).slice(0, 300),
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: TRANSPORT_EVENT.CHAT_APPROVAL,
          requestId: 'approval-dispatch-2-ok',
        }));
      });

      // F2-R5: raw provider onError / onComplete events from an earlier superseded turn MUST NOT
      // advance epoch or clear a live dispatch's pre-evaluated record on the same provider session.
      send.mockClear();
      const preCheckWhileLive = await Promise.resolve(installedGuard!('sess-approval', {
        toolName: 'Write',
        input: longWriteInput,
        cwd: '/tmp/safe-relay-workspace',
        toolUseId: 'tu-live-survives-late-cancel',
      }));
      expect(preCheckWhileLive).toEqual({ allow: true });
      guardedMock.fireError('sess-approval', { code: PROVIDER_ERROR_CODES.CANCELLED, message: 'late cancel', recoverable: true });
      guardedMock.fireApproval('sess-approval', {
        id: 'approval-survives-late-cancel',
        description: 'Write src/long.ts',
        tool: 'Write',
        provider: 'qoder-sdk',
        providerToolUseId: 'tu-live-survives-late-cancel',
        inputPreview: JSON.stringify(longWriteInput).slice(0, 300),
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: TRANSPORT_EVENT.CHAT_APPROVAL,
          requestId: 'approval-survives-late-cancel',
        }));
      });

      // Owner turn (requiresSharedMachineAuthority() === false) is unaffected
      send.mockClear();
      vi.mocked(getTransportRuntime).mockReturnValue({
        requiresSharedMachineAuthority: () => false,
      } as never);

      fireApproval('sess-approval', {
        id: 'approval-owner',
        description: 'Read ~/.ssh/id_ed25519',
        tool: 'read',
        provider: 'qoder-sdk',
        inputPreview: '{"file_path":"/home/dev/.ssh/id_ed25519"}',
      });
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
          type: TRANSPORT_EVENT.CHAT_APPROVAL,
          requestId: 'approval-owner',
        }));
      });
    });
  });

  // ── wireProviderToRelay — onToolCall: AskUserQuestion ────────────────────
  describe('onToolCall AskUserQuestion', () => {
    const askInput = {
      questions: [{
        question: 'Pick an approach',
        header: 'Approach',
        multiSelect: false,
        options: [
          { label: 'A', description: 'first' },
          { label: 'B', description: 'second' },
        ],
      }],
    };

    it('emits ask.question (not a raw tool.call) once the call completes with its input', () => {
      const { provider, fireTool } = makeMockProvider({ blockingQuestions: true });
      wireProviderToRelay(provider);

      // Input streams in incrementally — the completed call carries the questions.
      fireTool('sess-a', { id: 'tu-1', name: 'AskUserQuestion', status: 'complete', input: askInput });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      const toolCalls = emitMock.mock.calls.filter((c) => c[1] === 'tool.call');
      expect(toolCalls).toHaveLength(0); // no raw "> AskUserQuestion {...}" line
      expect(askCalls).toHaveLength(1);
      const [sessionId, , payload, meta] = askCalls[0];
      expect(sessionId).toBe('sess-a');
      expect(payload.toolUseId).toBe('tu-1');
      expect(payload.questions).toEqual(askInput.questions);
      expect(payload.waitMs).toBe(120_000); // ASK_QUESTION_WAIT_MS — drives the web countdown
      expect(meta.eventId).toBe('transport-ask:sess-a:tu-1');
    });

    it('projects a nonblocking question immediately and only once', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);
      const tool = { id: 'codex-async-question:q1', name: 'AskUserQuestion', status: 'complete' as const,
        input: askInput, nonBlocking: true };
      fireTool('sess-a', tool);
      fireTool('sess-a', tool);
      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(1);
      expect(askCalls[0][2]).toMatchObject({ nonBlocking: true, toolUseId: tool.id, questions: askInput.questions });
      expect(askCalls[0][2]).not.toHaveProperty('waitMs');
    });

    it('does NOT emit at running (input not streamed yet) — avoids an empty card', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-a', { id: 'tu-2', name: 'AskUserQuestion', status: 'running', input: undefined });

      expect(emitMock).not.toHaveBeenCalled();
    });

    it('does not emit when the completed call carries no questions', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-a', { id: 'tu-3', name: 'AskUserQuestion', status: 'complete', input: {} });

      expect(emitMock).not.toHaveBeenCalled();
    });

    it('wraps a flat single-question input shape', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      const flat = { question: 'Pick', header: 'H', multiSelect: false, options: [{ label: 'A', description: 'a' }] };
      fireTool('sess-a', { id: 'tu-4', name: 'AskUserQuestion', status: 'complete', input: flat });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(1);
      expect(askCalls[0][2].questions).toEqual([flat]);
    });

    it('suppresses the tool_result of an answered AskUserQuestion (no stray error line)', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      // Card emitted for the completed call…
      fireTool('sess-z', { id: 'tu-ans', name: 'AskUserQuestion', status: 'complete', input: askInput });
      emitMock.mockClear();
      // …then the SDK re-emits its tool_result as a generic name:'tool' event,
      // marked error because the answer came via canUseTool deny.
      fireTool('sess-z', { id: 'tu-ans', name: 'tool', status: 'error', output: '[H] A', detail: { kind: 'tool_result' } });

      expect(emitMock).not.toHaveBeenCalled(); // suppressed — no "< error:" line
    });

    it('still emits a normal tool.call for non-AskUserQuestion tools', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-a', { id: 'tu-read', name: 'Read', status: 'running', input: { file_path: '/x' } });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      const toolCalls = emitMock.mock.calls.filter((c) => c[1] === 'tool.call');
      expect(askCalls).toHaveLength(0);
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0][2].tool).toBe('Read');
    });

    it('normalizes Antigravity ask_question (string[] options + is_multi_select) to ask.question', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-agy', {
        id: 'agy-1',
        name: 'ask_question',
        status: 'complete',
        input: {
          question: 'Pick targets',
          header: 'Targets',
          is_multi_select: true,
          options: ['Web', 'Daemon'],
        },
      });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      const toolCalls = emitMock.mock.calls.filter((c) => c[1] === 'tool.call');
      expect(toolCalls).toHaveLength(0);
      expect(askCalls).toHaveLength(1);
      expect(askCalls[0][2]).toEqual({
        toolUseId: 'agy-1',
        questions: [{
          question: 'Pick targets',
          header: 'Targets',
          multiSelect: true,
          options: [{ label: 'Web' }, { label: 'Daemon' }],
        }],
        nonBlocking: true,
      });

      // Native non-MCP answer result clears pending tracking and emits tool.result so nonBlocking card closes
      emitMock.mockClear();
      fireTool('sess-agy', { id: 'agy-1', name: 'tool', status: 'complete', output: '[Targets] Web' });
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')).toHaveLength(1);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')[0][2]).toMatchObject({
        toolCallId: 'agy-1',
        output: '[Targets] Web',
      });
    });

    it('surfaces Antigravity ask_question with populated input at running without duplicating on complete (nonBlocking=true once; blocking promotes on same eventId)', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      const input = { question: 'Continue?', options: ['Yes', 'No'], is_multi_select: false };
      fireTool('sess-agy', { id: 'agy-run', name: 'ask_question', status: 'running', input });
      fireTool('sess-agy', { id: 'agy-run', name: 'ask_question', status: 'complete', input });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(2);
      expect(askCalls[0][2]).toMatchObject({
        toolUseId: 'agy-run',
        waitMs: 120_000,
        questions: [{
          question: 'Continue?',
          multiSelect: false,
          options: [{ label: 'Yes' }, { label: 'No' }],
        }],
      });
      expect(askCalls[1][2]).toMatchObject({ toolUseId: 'agy-run', nonBlocking: true });
      expect(askCalls[1][3]?.eventId).toBe(askCalls[0][3]?.eventId);

      // Explicit nonBlocking=true (agy-sdk step_update): emits once at running and deduplicates complete
      emitMock.mockClear();
      fireTool('sess-agy', { id: 'agy-step-nb', name: 'ask_question', status: 'running', nonBlocking: true, input });
      fireTool('sess-agy', { id: 'agy-step-nb', name: 'ask_question', status: 'complete', nonBlocking: true, input });
      const stepCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(stepCalls).toHaveLength(1);
      expect(stepCalls[0][2]).toMatchObject({ toolUseId: 'agy-step-nb', nonBlocking: true });
    });

    it('falls back to generic tool.call + tool.result when ask_question has malformed object, invalid JSON string, or completed empty input', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      // 1. Malformed object at completion
      fireTool('sess-agy', { id: 'agy-malformed', name: 'ask_question', status: 'complete', input: { foo: 'bar' } });
      // 2. Invalid JSON string (running then complete — emits tool.call once + tool.result)
      fireTool('sess-agy', { id: 'agy-bad-json', name: 'ask_question', status: 'running', input: '{not valid json' });
      fireTool('sess-agy', { id: 'agy-bad-json', name: 'ask_question', status: 'complete', input: '{not valid json' });
      // 3. Completed empty object
      fireTool('sess-agy', { id: 'agy-empty', name: 'ask_question', status: 'complete', input: {} });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      const toolCalls = emitMock.mock.calls.filter((c) => c[1] === 'tool.call');
      const toolResults = emitMock.mock.calls.filter((c) => c[1] === 'tool.result');
      expect(askCalls).toHaveLength(0);
      expect(toolCalls).toHaveLength(3);
      expect(toolCalls.map((c) => c[2].toolCallId)).toEqual(['agy-malformed', 'agy-bad-json', 'agy-empty']);
      expect(toolResults).toHaveLength(3);
    });

    it('surfaces Antigravity ACP "Run ask_question" at running as blocking waitMs, promotes on complete without answer, and consumes following generic tool result', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      const input = { question: 'Approve deploy?', options: ['Yes', 'No'], is_multi_select: false };
      fireTool('sess-agy-acp', { id: 'agy-acp-1', name: 'Run ask_question', status: 'running', input });
      fireTool('sess-agy-acp', { id: 'agy-acp-1', name: 'Run ask_question', status: 'complete', input });
      fireTool('sess-agy-acp', { id: 'agy-acp-1', name: 'tool', status: 'complete', output: 'Yes' });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      const toolCalls = emitMock.mock.calls.filter((c) => c[1] === 'tool.call');
      const toolResults = emitMock.mock.calls.filter((c) => c[1] === 'tool.result');
      expect(askCalls).toHaveLength(2);
      expect(askCalls[0][2]).toEqual({
        toolUseId: 'agy-acp-1',
        questions: [{
          question: 'Approve deploy?',
          multiSelect: false,
          options: [{ label: 'Yes' }, { label: 'No' }],
        }],
        waitMs: 120_000,
      });
      expect(askCalls[1][2]).toMatchObject({
        toolUseId: 'agy-acp-1',
        nonBlocking: true,
      });
      expect(askCalls[1][3]?.eventId).toBe(askCalls[0][3]?.eventId);
      expect(toolCalls).toHaveLength(0);
      expect(toolResults).toHaveLength(1);
      expect(toolResults[0][2]).toMatchObject({ toolCallId: 'agy-acp-1', output: 'Yes' });
    });

    it('surfaces "Run ask_question {...}" inline JSON at running as blocking, promotes immediately on same-ID complete without duplicate at turn end', () => {
      const { provider, fireTool, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-agy-acp', {
        id: 'agy-acp-inline',
        name: 'Run ask_question {"questions":[{"question":"Which region?","options":["US","EU"]}]}',
        status: 'running',
      });
      const askCallsAtRunning = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCallsAtRunning).toHaveLength(1);
      expect(askCallsAtRunning[0][2].waitMs).toBe(120_000);
      expect(askCallsAtRunning[0][2].nonBlocking).toBeUndefined();
      expect(askCallsAtRunning[0][2].questions).toEqual([{
        question: 'Which region?',
        options: [{ label: 'US' }, { label: 'EU' }],
      }]);

      // Mid-turn same-ID complete without answer promotes immediately on the same eventId
      fireTool('sess-agy-acp', {
        id: 'agy-acp-inline',
        name: 'Run ask_question {"questions":[{"question":"Which region?","options":["US","EU"]}]}',
        status: 'complete',
      });
      const askCallsAfterToolComplete = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCallsAfterToolComplete).toHaveLength(2);
      expect(askCallsAfterToolComplete[1][2]).toMatchObject({
        toolUseId: 'agy-acp-inline',
        nonBlocking: true,
      });
      expect(askCallsAfterToolComplete[1][2]).not.toHaveProperty('waitMs');
      expect(askCallsAfterToolComplete[1][3]?.eventId).toBe(askCallsAtRunning[0][3]?.eventId);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call')).toHaveLength(0);

      // Subsequent turn completion must NOT emit a duplicate promotion
      fireComplete('sess-agy-acp', { id: 'msg-premature', content: '', timestamp: Date.now() });
      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(2);
    });

    it('isolates stale complete frames by toolUseId, promotes unanswered running ACP on premature turn complete, and respects live InteractiveQuestionAnswerer pauses', () => {
      const { provider, fireTool, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      // 1. Running ACP Q1 superseded by Q2; late Q1 complete must NOT promote/clear active Q2
      fireTool('sess-stale-acp', {
        id: 'acp-q1',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Q1?', options: ['A'] },
      });
      fireTool('sess-stale-acp', {
        id: 'acp-q2',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Q2?', options: ['B'] },
      });
      fireTool('sess-stale-acp', {
        id: 'acp-q1',
        name: 'Run ask_question',
        status: 'complete',
        input: { question: 'Q1?', options: ['A'] },
      });
      const staleAfterQ1Complete = emitMock.mock.calls.filter((c) => c[0] === 'sess-stale-acp' && c[1] === 'ask.question');
      expect(staleAfterQ1Complete).toHaveLength(2);
      expect(staleAfterQ1Complete.every((c) => c[2].waitMs === 120_000)).toBe(true);

      // Premature turn end still promotes active Q2 (not Q1) on Q2's eventId
      fireComplete('sess-stale-acp', { id: 'msg-stale-end', content: '', timestamp: Date.now() });
      const staleAfterTurnEnd = emitMock.mock.calls.filter((c) => c[0] === 'sess-stale-acp' && c[1] === 'ask.question');
      expect(staleAfterTurnEnd).toHaveLength(3);
      expect(staleAfterTurnEnd[2][2]).toMatchObject({ toolUseId: 'acp-q2', nonBlocking: true });
      expect(staleAfterTurnEnd[2][3]?.eventId).toBe(staleAfterQ1Complete[1][3]?.eventId);

      // 2. Generic 'tool' error without native answer promotes blocking ACP wait to nonBlocking=true
      fireTool('sess-gen-err', {
        id: 'acp-gen-err',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Generic error?', options: ['Retry'] },
      });
      fireTool('sess-gen-err', {
        id: 'acp-gen-err',
        name: 'tool',
        status: 'error',
        output: 'aborted',
      });
      const genErrAsks = emitMock.mock.calls.filter((c) => c[0] === 'sess-gen-err' && c[1] === 'ask.question');
      expect(genErrAsks).toHaveLength(2);
      expect(genErrAsks[1][2]).toMatchObject({ toolUseId: 'acp-gen-err', nonBlocking: true });
      expect(genErrAsks[1][3]?.eventId).toBe(genErrAsks[0][3]?.eventId);

      // 3. InteractiveQuestionAnswerer provider still paused keeps pause intact even if complete arrives
      const { provider: interactiveProvider, fireTool: fireInteractive } = makeMockProvider();
      (interactiveProvider as any).resolvePendingQuestion = vi.fn(() => 'resolved');
      (interactiveProvider as any).hasPendingQuestion = vi.fn(() => true);
      wireProviderToRelay(interactiveProvider);
      fireInteractive('sess-still-paused', {
        id: 'tu-paused',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Still paused?', options: ['Yes'] },
      });
      fireInteractive('sess-still-paused', {
        id: 'tu-paused',
        name: 'Run ask_question',
        status: 'complete',
        input: { question: 'Still paused?', options: ['Yes'] },
      });
      const pausedAsks = emitMock.mock.calls.filter((c) => c[0] === 'sess-still-paused' && c[1] === 'ask.question');
      expect(pausedAsks).toHaveLength(1);
      expect(pausedAsks[0][2].waitMs).toBe(120_000);
    });

    it('emits tool.result once on canonical ask_question complete with native answer and never promotes expired native waits on late error/empty complete + idle', () => {
      // 1. Canonical ask_question running -> complete(output='Yes') -> trailing generic tool(output='Yes')
      const { provider: p1, fireTool: fireTool1, fireComplete: fireComplete1 } = makeMockProvider();
      wireProviderToRelay(p1);
      fireTool1('sess-canon-ans', {
        id: 'acp-canon-ans',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Canonical answered?', options: ['Yes', 'No'] },
      });
      fireTool1('sess-canon-ans', {
        id: 'acp-canon-ans',
        name: 'Run ask_question',
        status: 'complete',
        input: { question: 'Canonical answered?', options: ['Yes', 'No'] },
        output: 'Yes',
      });
      // Trailing duplicate generic tool frame must not re-emit tool.result or leak tool.call
      fireTool1('sess-canon-ans', {
        id: 'acp-canon-ans',
        name: 'tool',
        status: 'complete',
        output: 'Yes',
      });
      fireComplete1('sess-canon-ans', { id: 'msg-canon-end', content: 'done', timestamp: Date.now() });

      const canonAsks = emitMock.mock.calls.filter((c) => c[0] === 'sess-canon-ans' && c[1] === 'ask.question');
      const canonResults = emitMock.mock.calls.filter((c) => c[0] === 'sess-canon-ans' && c[1] === 'tool.result');
      const canonCalls = emitMock.mock.calls.filter((c) => c[0] === 'sess-canon-ans' && c[1] === 'tool.call');
      expect(canonAsks).toHaveLength(1);
      expect(canonAsks[0][2].waitMs).toBe(120_000);
      expect(canonResults).toHaveLength(1);
      expect(canonResults[0][2]).toMatchObject({ toolCallId: 'acp-canon-ans', output: 'Yes' });
      expect(canonCalls).toHaveLength(0);

      // 2. Native blocking wait expired (> 120_000ms) followed by generic error / empty complete + onComplete + idle -> zero nonBlocking reopening
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_797_300_000_000);
        let paused = true;
        const { provider: p2, fireTool: fireTool2, fireComplete: fireComplete2 } = makeMockProvider({
          blockingQuestions: true,
          hasPendingQuestion: () => paused,
        });
        wireProviderToRelay(p2);

        fireTool2('sess-native-exp', {
          id: 'tu-exp-err',
          name: 'AskUserQuestion',
          status: 'complete',
          input: { questions: [{ question: 'Expired wait?', options: [{ label: 'A' }] }] },
        });
        expect((p2 as any).hasPendingQuestion()).toBe(true);
        paused = false;
        expect((p2 as any).hasPendingQuestion()).toBe(false);
        vi.advanceTimersByTime(120_001);
        fireTool2('sess-native-exp', {
          id: 'tu-exp-err',
          name: 'tool',
          status: 'error',
          output: 'timeout fallback',
        });
        fireComplete2('sess-native-exp', { id: 'msg-exp-end', content: 'continued', timestamp: Date.now() });
        timelineEmitter.emit('sess-native-exp', 'session.state', { state: 'idle' }, { source: 'daemon', confidence: 'high' });

        const expAsks = emitMock.mock.calls.filter((c) => c[0] === 'sess-native-exp' && c[1] === 'ask.question');
        expect(expAsks).toHaveLength(1);
        expect(expAsks[0][2].waitMs).toBe(120_000);

        // Same native expiry when canonical empty complete arrives after 120_000ms -> still zero nonBlocking reopening
        paused = true;
        fireTool2('sess-native-exp-empty', {
          id: 'tu-exp-empty',
          name: 'Run ask_question',
          status: 'running',
          input: { question: 'Expired empty complete?', options: ['A'] },
        });
        paused = false;
        vi.advanceTimersByTime(120_001);
        fireTool2('sess-native-exp-empty', {
          id: 'tu-exp-empty',
          name: 'Run ask_question',
          status: 'complete',
          input: { question: 'Expired empty complete?', options: ['A'] },
        });
        fireComplete2('sess-native-exp-empty', { id: 'msg-exp-empty-end', content: 'continued', timestamp: Date.now() });
        timelineEmitter.emit('sess-native-exp-empty', 'session.state', { state: 'idle' }, { source: 'daemon', confidence: 'high' });
        const expEmptyAsks = emitMock.mock.calls.filter((c) => c[0] === 'sess-native-exp-empty' && c[1] === 'ask.question');
        expect(expEmptyAsks).toHaveLength(1);
        expect(expEmptyAsks[0][2].waitMs).toBe(120_000);

        // Also test non-InteractiveQuestionAnswerer explicit close after >= 120_000ms STILL promotes to nonBlocking=true
        const { provider: p3, fireTool: fireTool3 } = makeMockProvider();
        wireProviderToRelay(p3);
        fireTool3('sess-acp-past-wait', {
          id: 'acp-past-wait',
          name: 'Run ask_question',
          status: 'running',
          input: { question: 'ACP closed after 120s?', options: ['Ok'] },
        });
        vi.advanceTimersByTime(120_001);
        fireTool3('sess-acp-past-wait', {
          id: 'acp-past-wait',
          name: 'Run ask_question',
          status: 'complete',
          input: { question: 'ACP closed after 120s?', options: ['Ok'] },
        });
        const acpPastAsks = emitMock.mock.calls.filter((c) => c[0] === 'sess-acp-past-wait' && c[1] === 'ask.question');
        expect(acpPastAsks).toHaveLength(2);
        expect(acpPastAsks[1][2]).toMatchObject({ toolUseId: 'acp-past-wait', nonBlocking: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps completed, explicit nonBlocking, running MCP ask_user, and non-paused InteractiveQuestionAnswerer calls nonBlocking=true', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      // 1. Complete ask_question without InteractiveQuestionAnswerer -> immediate nonBlocking=true
      fireTool('sess-nb', {
        id: 'tu-complete',
        name: 'Run ask_question',
        status: 'complete',
        input: { question: 'Completed ask?', options: ['Ok'] },
      });
      // 2. Running step_update with explicit nonBlocking=true -> immediate nonBlocking=true
      fireTool('sess-nb', {
        id: 'tu-explicit-nb',
        name: 'Run ask_question',
        status: 'running',
        nonBlocking: true,
        input: { question: 'Step update ask?', options: ['Ok'] },
      });
      // 3. Running MCP ask_user -> immediate nonBlocking=true + mcpAskUser=true
      fireTool('sess-nb', {
        id: 'tu-mcp-running',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'running',
        input: { questions: [{ question: 'MCP running ask?', options: [{ label: 'Ok' }] }] },
      });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(3);
      for (const call of askCalls) {
        expect(call[2].nonBlocking).toBe(true);
        expect(call[2].waitMs).toBeUndefined();
      }
      expect(askCalls[2][2].mcpAskUser).toBe(true);

      // 4. Provider supporting InteractiveQuestionAnswerer with hasPendingQuestion === false -> immediate nonBlocking=true even at running
      const { provider: interactiveProvider, fireTool: fireInteractiveTool } = makeMockProvider();
      (interactiveProvider as any).resolvePendingQuestion = vi.fn(() => 'no_pending');
      (interactiveProvider as any).hasPendingQuestion = vi.fn(() => false);
      wireProviderToRelay(interactiveProvider);
      fireInteractiveTool('sess-nb-interactive', {
        id: 'tu-no-wait',
        name: 'Run ask_question',
        status: 'running',
        input: { question: 'Interactive without wait?', options: ['Ok'] },
      });
      const interactiveCall = emitMock.mock.calls.filter((c) => c[0] === 'sess-nb-interactive' && c[1] === 'ask.question');
      expect(interactiveCall).toHaveLength(1);
      expect(interactiveCall[0][2].nonBlocking).toBe(true);
      expect(interactiveCall[0][2].waitMs).toBeUndefined();
    });

    it('forces nonBlocking=true for AskUserQuestion when provider lacks resolvePendingQuestion/resolvePendingQuestionAsync', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-no-blocking', { id: 'tu-nb', name: 'AskUserQuestion', status: 'complete', input: askInput });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(1);
      expect(askCalls[0][2]).toMatchObject({
        toolUseId: 'tu-nb',
        questions: askInput.questions,
        nonBlocking: true,
      });
      expect(askCalls[0][2]).not.toHaveProperty('waitMs');
    });

    it('forces nonBlocking=true immediately when a resolvePendingQuestion provider reports hasPendingQuestion=false for that toolUseId', () => {
      const { provider, fireTool } = makeMockProvider({
        blockingQuestions: true,
        hasPendingQuestion: (_sid, tid) => tid === 'tu-other-active',
      });
      wireProviderToRelay(provider);

      fireTool('sess-mismatch-wait', { id: 'tu-unpaused', name: 'AskUserQuestion', status: 'complete', input: askInput });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(1);
      expect(askCalls[0][2]).toMatchObject({
        toolUseId: 'tu-unpaused',
        questions: askInput.questions,
        nonBlocking: true,
      });
      expect(askCalls[0][2]).not.toHaveProperty('waitMs');
    });

    it('promotes unanswered blocking ask.question to nonBlocking=true on premature onComplete and deduplicates repeat complete', () => {
      let live = true;
      const { provider, fireTool, fireComplete } = makeMockProvider({
        blockingQuestions: true,
        hasPendingQuestion: () => live,
      });
      wireProviderToRelay(provider);

      fireTool('sess-premature', { id: 'tu-prem', name: 'AskUserQuestion', status: 'complete', input: askInput });
      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(1);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')[0][2].waitMs).toBe(120_000);

      live = false;
      fireComplete('sess-premature', makeMessage({ sessionId: 'sess-premature', content: '' }));
      fireComplete('sess-premature', makeMessage({ sessionId: 'sess-premature', content: '' }));

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(2);
      expect(askCalls[1][2]).toMatchObject({
        toolUseId: 'tu-prem',
        questions: askInput.questions,
        nonBlocking: true,
      });
      expect(askCalls[1][2]).not.toHaveProperty('waitMs');
      expect(askCalls[1][3]?.eventId).toBe(askCalls[0][3]?.eventId);
    });

    it('promotes blocking ask.question on CANCELLED or non-retryable error, skips retryable error and post-waitMs expiry', () => {
      vi.useFakeTimers();
      try {
        let live = true;
        const { provider, fireTool, fireError } = makeMockProvider({
          blockingQuestions: true,
          hasPendingQuestion: () => live,
        });
        wireProviderToRelay(provider);

        // Retryable error must NOT promote prematurely
        fireTool('sess-err-retry', { id: 'tu-retry', name: 'AskUserQuestion', status: 'complete', input: askInput });
        live = false;
        fireError('sess-err-retry', {
          code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
          message: 'API Error: 529 overloaded_error',
          recoverable: true,
          details: { status: 529 },
        });
        expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(1);

        // CANCELLED promotes immediately
        fireError('sess-err-retry', { code: 'CANCELLED', message: 'cancelled', recoverable: true });
        let askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
        expect(askCalls).toHaveLength(2);
        expect(askCalls[1][2].nonBlocking).toBe(true);

        // Post-waitMs completion does NOT promote
        emitMock.mockClear();
        live = true;
        fireTool('sess-expired', { id: 'tu-exp', name: 'AskUserQuestion', status: 'complete', input: askInput });
        live = false;
        vi.advanceTimersByTime(120_001);
        fireError('sess-expired', { code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'fatal', recoverable: false });
        askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
        expect(askCalls).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores unattributed user messages, skips promotion when explicitly answered or native tool.result completed, and promotes on idle', () => {
      let stillLive = true;
      const { provider, fireTool, fireComplete } = makeMockProvider({
        blockingQuestions: true,
        hasPendingQuestion: () => stillLive,
      });
      wireProviderToRelay(provider);

      // Unrelated user.message (no askToolUseId) must NOT clear blocking wait; once wait drops, idle still promotes once
      fireTool('sess-unrel', { id: 'tu-unrel', name: 'AskUserQuestion', status: 'complete', input: askInput });
      emitTransportUserMessage('sess-unrel', 'Unrelated status ping');
      for (const listener of timelineListeners) {
        listener({ type: 'user.message', sessionId: 'sess-unrel', payload: { text: 'Another unrelated message' } });
      }
      for (const listener of timelineListeners) {
        listener({ type: 'session.state', sessionId: 'sess-unrel', payload: { state: 'idle' } });
      }
      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(1); // still live -> not yet promoted

      stillLive = false;
      for (const listener of timelineListeners) {
        listener({ type: 'session.state', sessionId: 'sess-unrel', payload: { state: 'idle' } });
      }
      fireComplete('sess-unrel', makeMessage({ sessionId: 'sess-unrel', content: '' }));
      const unrelAsks = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(unrelAsks).toHaveLength(2);
      expect(unrelAsks[1][2]).toMatchObject({ toolUseId: 'tu-unrel', nonBlocking: true });
      expect(unrelAsks[1][3]?.eventId).toBe(unrelAsks[0][3]?.eventId);

      // Explicit askToolUseId answer prevents premature promotion on complete
      emitMock.mockClear();
      stillLive = true;
      fireTool('sess-live', { id: 'tu-live', name: 'AskUserQuestion', status: 'complete', input: askInput });
      stillLive = false;
      emitTransportUserMessage('sess-live', 'Option A', { askToolUseId: 'tu-live' });
      fireComplete('sess-live', makeMessage({ sessionId: 'sess-live', content: '' }));
      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(1);

      // Native successful tool.result clears blocking wait before onComplete and emits tool.result
      emitMock.mockClear();
      stillLive = true;
      fireTool('sess-native-done', { id: 'tu-native-done', name: 'AskUserQuestion', status: 'complete', input: askInput });
      stillLive = false;
      fireTool('sess-native-done', { id: 'tu-native-done', name: 'tool', status: 'complete', output: 'Yes' });
      fireComplete('sess-native-done', makeMessage({ sessionId: 'sess-native-done', content: '' }));
      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(1);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')).toHaveLength(1);
    });

    it('keeps running empty "Run ask_question" silent and falls back to generic tool.call on completed empty input', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-agy-acp', { id: 'agy-acp-empty', name: 'Run ask_question', status: 'running', input: {} });
      expect(emitMock).not.toHaveBeenCalled();

      fireTool('sess-agy-acp', { id: 'agy-acp-empty', name: 'Run ask_question', status: 'complete', input: {} });
      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(0);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call')).toHaveLength(1);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')).toHaveLength(1);
    });

    it('does not treat "Run echo ask_question" as an ask_question tool', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      fireTool('sess-agy-acp', { id: 'echo-1', name: 'Run echo ask_question', status: 'running', input: { question: 'ignored' } });
      fireTool('sess-agy-acp', { id: 'echo-1', name: 'Run echo ask_question', status: 'complete', input: { question: 'ignored' }, output: 'ok' });

      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(0);
      const toolCalls = emitMock.mock.calls.filter((c) => c[1] === 'tool.call');
      const toolResults = emitMock.mock.calls.filter((c) => c[1] === 'tool.result');
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0][2].tool).toBe('Run echo ask_question');
      expect(toolResults).toHaveLength(1);
    });

    it('surfaces MCP-prefixed ask_user and call_mcp_tool wrappers once and suppresses raw tool_call/tool_result leakage', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      const input = {
        questions: [{ question: 'Deploy target?', options: [{ label: 'Staging (Recommended)' }, { label: 'Prod' }] }],
      };
      for (const [idx, name] of [
        'mcp__imcodes-memory__ask_user',
        'mcp_imcodes-memory_ask_user',
        'imcodes-memory/ask_user',
      ].entries()) {
        const id = `mcp-ask-${idx}`;
        fireTool('sess-mcp', { id, name, status: 'running', input });
        fireTool('sess-mcp', {
          id,
          name,
          status: 'complete',
          input,
          output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 1 }),
        });
      }

      // call_mcp_tool lazy wrapper: empty running Arguments stays silent until complete populates Arguments.
      fireTool('sess-mcp', {
        id: 'mcp-wrap-1',
        name: 'call_mcp_tool',
        status: 'running',
        input: { ServerName: 'imcodes-memory', ToolName: 'ask_user' },
      });
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call')).toHaveLength(0);
      fireTool('sess-mcp', {
        id: 'mcp-wrap-1',
        name: 'call_mcp_tool',
        status: 'complete',
        input: { ServerName: 'imcodes-memory', ToolName: 'ask_user', Arguments: input },
        output: JSON.stringify({ status: 'ok', surfaced: true }),
      });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(4);
      expect(askCalls.map((c) => c[2].toolUseId)).toEqual(['mcp-ask-0', 'mcp-ask-1', 'mcp-ask-2', 'mcp-wrap-1']);
      for (const call of askCalls) {
        expect(call[2].nonBlocking).toBe(true);
        expect(call[2].waitMs).toBeUndefined();
      }
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call')).toHaveLength(0);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')).toHaveLength(0);

      // Empty questions on completed call_mcp_tool wrapper falls back to generic tool without emitting ask.question.
      fireTool('sess-mcp', {
        id: 'mcp-wrap-empty',
        name: 'call_mcp_tool',
        status: 'complete',
        input: { ServerName: 'imcodes-memory', ToolName: 'ask_user', Arguments: { questions: [] } },
      });
      // Rejected shapes ({ question: 'Choose' }, string options, unknown keys) must also render as normal tool + error, never ask.question.
      fireTool('sess-mcp', {
        id: 'mcp-ask-bad-top',
        name: 'mcp__imcodes-memory__ask_user',
        status: 'running',
        input: { question: 'Choose' },
      });
      fireTool('sess-mcp', {
        id: 'mcp-ask-bad-top',
        name: 'mcp__imcodes-memory__ask_user',
        status: 'complete',
        input: { question: 'Choose' },
        output: 'Invalid arguments: questions required',
      });
      fireTool('sess-mcp', {
        id: 'mcp-wrap-bad-opt',
        name: 'call_mcp_tool',
        status: 'complete',
        input: { ServerName: 'imcodes-memory', ToolName: 'ask_user', Arguments: { questions: [{ question: 'Pick?', options: ['A'] }] } },
        output: 'Invalid arguments: expected object',
      });
      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question')).toHaveLength(4);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call')).toHaveLength(3);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')).toHaveLength(3);
    });

    it('surfaces Run mcp_imcodes-memory_ask_user and call_mcp_tool ask_user with host toolSummary, keeps running toolSummary-only silent, and rejects invalid shapes', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      const liveInput = {
        questions: [
          {
            question: 'Confirm pricing formula?',
            header: 'Pricing',
            options: [{ label: 'Formula A (Recommended)' }, { label: 'Formula B' }],
          },
          {
            question: 'Confirm target environment?',
            header: 'Environment',
            options: [{ label: 'Staging' }, { label: 'Prod' }],
          },
        ],
        toolSummary: 'Confirm pricing formula and target environment for 50 QIDD points-zone goods',
      };

      // 1. Live agy-sdk payload on running + complete emits ask.question once without generic tool.call
      fireTool('sess-agy-mcp', {
        id: 'call_4838477385495512747',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'running',
        input: liveInput,
      });
      fireTool('sess-agy-mcp', {
        id: 'call_4838477385495512747',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'complete',
        input: liveInput,
        output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 2 }),
      });

      // 2. Streaming toolSummary-only while running stays silent (no premature fallbackAskToolCallIds),
      //    then surfaces ask.question once complete populates questions.
      fireTool('sess-agy-mcp', {
        id: 'call-stream-summary-then-questions',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'running',
        input: { toolSummary: 'Waiting...' },
      });
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call')).toHaveLength(0);
      fireTool('sess-agy-mcp', {
        id: 'call-stream-summary-then-questions',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'complete',
        input: liveInput,
        output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 2 }),
      });

      // 3. call_mcp_tool wrapping ask_user with toolSummary inside Arguments
      fireTool('sess-agy-mcp', {
        id: 'call-wrap-summary',
        name: 'call_mcp_tool',
        status: 'complete',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: liveInput,
          toolSummary: 'Outer host summary',
        },
        output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 2 }),
      });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(3);
      expect(askCalls.map((c) => c[2].toolUseId)).toEqual([
        'call_4838477385495512747',
        'call-stream-summary-then-questions',
        'call-wrap-summary',
      ]);
      expect(askCalls[0][2].nonBlocking).toBe(true);
      expect(askCalls[0][2].waitMs).toBeUndefined();
      expect(askCalls[1][2].nonBlocking).toBe(true);
      expect(askCalls[2][2].nonBlocking).toBe(true);
      expect(askCalls[0][2].questions).toHaveLength(2);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call')).toHaveLength(0);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')).toHaveLength(0);

      // 4. Completed toolSummary-only without questions and non-string/unknown-key inputs fall back to generic tool.call
      fireTool('sess-agy-mcp', {
        id: 'call-complete-summary-only',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'running',
        input: { toolSummary: 'Waiting...' },
      });
      fireTool('sess-agy-mcp', {
        id: 'call-complete-summary-only',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'complete',
        input: { toolSummary: 'Waiting...' },
        output: 'validation_failed',
      });
      fireTool('sess-agy-mcp', {
        id: 'call-bad-summary-type',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'complete',
        input: { questions: liveInput.questions, toolSummary: 123 },
        output: 'validation_failed',
      });
      fireTool('sess-agy-mcp', {
        id: 'call-bad-extra-key',
        name: 'Run mcp_imcodes-memory_ask_user',
        status: 'complete',
        input: { questions: liveInput.questions, toolSummary: 'ok', extraUnknown: 'foo' },
        output: 'validation_failed',
      });
      fireTool('sess-agy-mcp', {
        id: 'call-bad-outer-summary-type',
        name: 'call_mcp_tool',
        status: 'complete',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: { questions: liveInput.questions },
          toolSummary: 123,
        },
        output: 'validation_failed',
      });
      // 5. Inline JSON title + host-placeholder { toolSummary } extracts questions identically,
      //    while valid inline JSON + explicit invalid input fails closed without falling back to inline JSON.
      fireTool('sess-agy-mcp', {
        id: 'call-inline-direct-placeholder',
        name: `Run mcp_imcodes-memory_ask_user ${JSON.stringify({ questions: liveInput.questions })}`,
        status: 'complete',
        input: { toolSummary: 'Host metadata only' },
        output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 2 }),
      });
      fireTool('sess-agy-mcp', {
        id: 'call-inline-wrap-placeholder',
        name: `Run call_mcp_tool ${JSON.stringify({
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: { questions: liveInput.questions },
        })}`,
        status: 'complete',
        input: { toolSummary: 'Host metadata only' },
        output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 2 }),
      });
      fireTool('sess-agy-mcp', {
        id: 'call-inline-direct-explicit-invalid',
        name: `Run mcp_imcodes-memory_ask_user ${JSON.stringify({ questions: liveInput.questions })}`,
        status: 'complete',
        input: { questions: liveInput.questions, toolSummary: 123 },
        output: 'validation_failed',
      });
      fireTool('sess-agy-mcp', {
        id: 'call-inline-wrap-explicit-invalid',
        name: `Run call_mcp_tool ${JSON.stringify({
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: { questions: liveInput.questions },
        })}`,
        status: 'complete',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: { questions: liveInput.questions, toolSummary: 123 },
        },
        output: 'validation_failed',
      });

      // Native AskUserQuestion / ask_question retain original inputForEmptyCheck and fall back to generic tool.call when completed with metadata only.
      fireTool('sess-agy-mcp', {
        id: 'call-native-metadata-fallback',
        name: 'AskUserQuestion',
        status: 'complete',
        input: { toolSummary: 'Metadata' },
        output: 'done',
      });

      expect(emitMock.mock.calls.filter((c) => c[1] === 'ask.question').map((c) => c[2].toolUseId)).toEqual([
        'call_4838477385495512747',
        'call-stream-summary-then-questions',
        'call-wrap-summary',
        'call-inline-direct-placeholder',
        'call-inline-wrap-placeholder',
      ]);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call').map((c) => c[2].toolCallId)).toEqual([
        'call-complete-summary-only',
        'call-bad-summary-type',
        'call-bad-extra-key',
        'call-bad-outer-summary-type',
        'call-inline-direct-explicit-invalid',
        'call-inline-wrap-explicit-invalid',
        'call-native-metadata-fallback',
      ]);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')).toHaveLength(7);
    });

    it('surfaces live Antigravity "MCP Tool ask_user" with call_mcp_tool wrapper input and rejects "MCP Tool search_memory"', () => {
      const { provider, fireTool } = makeMockProvider();
      wireProviderToRelay(provider);

      const liveQuestions = [
        {
          header: 'Scope',
          question: 'Pick target?',
          options: [{ label: 'Option A (Recommended)' }, { label: 'Option B' }],
        },
      ];
      const wrappedPayload = {
        ServerName: 'imcodes-memory',
        ToolName: 'ask_user',
        Arguments: { questions: liveQuestions },
      };

      // Live call_9924740466854945939 shape: running then complete -> ask.question once, no tool.call/tool.result
      fireTool('sess-agy-mcp', {
        id: 'call_9924740466854945939',
        name: 'MCP Tool ask_user',
        status: 'running',
        input: wrappedPayload,
      });
      fireTool('sess-agy-mcp', {
        id: 'call_9924740466854945939',
        name: 'MCP Tool ask_user',
        status: 'complete',
        input: wrappedPayload,
        output: JSON.stringify({ status: 'ok', surfaced: true, questionCount: 1 }),
      });

      // Unrelated "MCP Tool search_memory" MUST fall through to normal tool.call/tool.result
      fireTool('sess-agy-mcp', {
        id: 'call_search_mem',
        name: 'MCP Tool search_memory',
        status: 'running',
        input: { ServerName: 'imcodes-memory', ToolName: 'search_memory', Arguments: { query: 'test' } },
      });
      fireTool('sess-agy-mcp', {
        id: 'call_search_mem',
        name: 'MCP Tool search_memory',
        status: 'complete',
        input: { ServerName: 'imcodes-memory', ToolName: 'search_memory', Arguments: { query: 'test' } },
        output: '{"results":[]}',
      });
      // Outer "MCP Tool ask_user" wrapping mismatched inner native alias or unexpected outer key MUST fail closed to tool.call
      fireTool('sess-agy-mcp', {
        id: 'call_ask_bypass_mismatch',
        name: 'MCP Tool ask_user',
        status: 'complete',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_question',
          Arguments: { questions: liveQuestions, unknownField: true },
          toolSummary: 123,
        },
        output: 'validation_failed',
      });
      fireTool('sess-agy-mcp', {
        id: 'call_ask_bypass_outer_key',
        name: 'MCP Tool ask_user',
        status: 'complete',
        input: {
          ServerName: 'imcodes-memory',
          ToolName: 'ask_user',
          Arguments: { questions: liveQuestions },
          unknownField: true,
        },
        output: 'validation_failed',
      });

      const askCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(askCalls).toHaveLength(1);
      expect(askCalls[0]?.[2]).toMatchObject({
        toolUseId: 'call_9924740466854945939',
        questions: [{
          header: 'Scope',
          question: 'Pick target?',
          options: [{ label: 'Option A (Recommended)' }, { label: 'Option B' }],
        }],
      });
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.call').map((c) => c[2].toolCallId)).toEqual([
        'call_search_mem',
        'call_ask_bypass_mismatch',
        'call_ask_bypass_outer_key',
      ]);
      expect(emitMock.mock.calls.filter((c) => c[1] === 'tool.result')).toHaveLength(3);
    });

    it('finalizes in-flight assistant.text BEFORE ask.question and deduplicates late delta.final / onComplete with trimEnd or different step messageId', () => {
      const { provider, fireDelta, fireTool, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      // 1. Pre-ask assistant prose streams into inFlightMessages
      fireDelta('sess-order', makeDelta({
        messageId: 'stream-1',
        delta: 'Let me clarify one detail first.\n',
      }));

      // 2. Model calls ask_question before delta.final arrives
      fireTool('sess-order', {
        id: 'call-ask-1',
        name: 'ask_question',
        status: 'running',
        input: { question: 'Which environment?', options: ['Staging', 'Prod'] },
      });

      // 3. 59ms later kimi-sdk / agy-sdk emits transcript-step delta.final with different messageId
      //    and trailing newline difference, then onComplete with .trimEnd()
      fireDelta('sess-order', makeDelta({
        messageId: 'acp-sess:step:24477',
        delta: 'Let me clarify one detail first.',
        final: true,
      }));
      fireComplete('sess-order', makeMessage({
        id: 'acp-sess:step:24477',
        content: 'Let me clarify one detail first.',
        metadata: { usage: { input_tokens: 90, output_tokens: 12, model_context_window: 200000 } },
      }));

      const timelineOrder = emitMock.mock.calls
        .filter((c) => c[1] === 'assistant.text' || c[1] === 'ask.question')
        .map((c) => ({
          type: c[1],
          text: c[2]?.text,
          streaming: c[2]?.streaming,
          nonBlocking: c[2]?.nonBlocking,
          waitMs: c[2]?.waitMs,
          eventId: c[3]?.eventId,
        }));
      expect(timelineOrder).toEqual([
        {
          type: 'assistant.text',
          text: 'Let me clarify one detail first.\n',
          streaming: true,
          nonBlocking: undefined,
          waitMs: undefined,
          eventId: 'transport:sess-order:stream-1',
        },
        {
          type: 'assistant.text',
          text: 'Let me clarify one detail first.\n',
          streaming: false,
          nonBlocking: undefined,
          waitMs: undefined,
          eventId: 'transport:sess-order:stream-1',
        },
        {
          type: 'ask.question',
          text: undefined,
          streaming: undefined,
          nonBlocking: undefined,
          waitMs: 120_000,
          eventId: 'transport-ask:sess-order:call-ask-1',
        },
        {
          type: 'ask.question',
          text: undefined,
          streaming: undefined,
          nonBlocking: true,
          waitMs: undefined,
          eventId: 'transport-ask:sess-order:call-ask-1',
        },
      ]);
      // No assistant.text emitted or persisted after ask.question
      const persistedTexts = appendMock.mock.calls
        .filter((c) => c[1]?.type === 'assistant.text')
        .map((c) => c[1]?.text);
      expect(persistedTexts).toEqual(['Let me clarify one detail first.\n']);
      expect(emitMock.mock.calls.some((c) => c[1] === 'usage.update' && c[2]?.inputTokens === 90)).toBe(true);
    });

    it('clears whitespace-only in-flight text before ask.question without emitting an empty bubble, and resets pre-ask dedup on user reply', () => {
      const { provider, fireDelta, fireTool, fireComplete } = makeMockProvider();
      wireProviderToRelay(provider);

      fireDelta('sess-ws', makeDelta({ messageId: 'stream-ws', delta: '   \n\t ' }));
      fireTool('sess-ws', {
        id: 'call-ask-ws',
        name: 'ask_question',
        status: 'running',
        input: { question: 'Ready?', options: ['Yes', 'No'] },
      });
      fireComplete('sess-ws', makeMessage({ id: 'stream-ws', content: '' }));

      expect(emitMock.mock.calls.filter((c) => c[1] === 'assistant.text' && c[2]?.streaming === false)).toHaveLength(0);
      expect(appendMock.mock.calls.filter((c) => c[1]?.type === 'assistant.text')).toHaveLength(0);
      const wsAskCalls = emitMock.mock.calls.filter((c) => c[1] === 'ask.question');
      expect(wsAskCalls.map((c) => ({
        eventId: c[3]?.eventId,
        waitMs: c[2]?.waitMs,
        nonBlocking: c[2]?.nonBlocking,
      }))).toEqual([
        { eventId: 'transport-ask:sess-ws:call-ask-ws', waitMs: 120_000, nonBlocking: undefined },
        { eventId: 'transport-ask:sess-ws:call-ask-ws', waitMs: undefined, nonBlocking: true },
      ]);

      // New user answer clears preAskFinalizedTexts so subsequent turn text is never suppressed
      emitMock.mockClear();
      fireDelta('sess-ws', makeDelta({ messageId: 'pre-2', delta: 'Confirming choice' }));
      fireTool('sess-ws', {
        id: 'call-ask-2',
        name: 'ask_question',
        status: 'running',
        input: { question: 'Proceed?', options: ['Go'] },
      });
      emitTransportUserMessage('sess-ws', 'Go');
      fireDelta('sess-ws', makeDelta({ messageId: 'post-2', delta: 'Confirming choice', final: true }));
      const postTexts = emitMock.mock.calls.filter(
        (c) => c[1] === 'assistant.text' && c[2]?.streaming === false && c[3]?.eventId === 'transport:sess-ws:post-2',
      );
      expect(postTexts).toHaveLength(1);
    });
  });
});

// ── useTimeline same-ID replacement (logic extracted for unit testing) ───────
//
// NOTE: The actual `useTimeline` hook (web/src/hooks/useTimeline.ts) is tested
// in a jsdom environment through web/test/. However, the same-eventId replacement
// logic it uses (appendEvent) can be tested here as a pure function to verify
// the core invariant: an event with an existing eventId replaces the prior version
// rather than being appended as a duplicate.

describe('same-eventId replacement semantics (appendEvent logic)', () => {
  /** Reproduces the appendEvent function from useTimeline */
  function appendEvent(
    prev: Array<{ eventId: string; payload: Record<string, unknown> }>,
    event: { eventId: string; payload: Record<string, unknown> },
  ) {
    // Fast path: check last 10 events for same-ID replacement
    for (let i = prev.length - 1; i >= Math.max(0, prev.length - 10); i--) {
      if (prev[i].eventId === event.eventId) {
        const updated = [...prev];
        updated[i] = event;
        return updated;
      }
    }
    return [...prev, event];
  }

  it('replaces an existing event when eventId matches (streaming typewriter effect)', () => {
    const initial = [
      { eventId: 'transport:sess:msg-1', payload: { text: 'hello ', streaming: true } },
    ];
    const updated = appendEvent(initial, {
      eventId: 'transport:sess:msg-1',
      payload: { text: 'hello world', streaming: true },
    });

    expect(updated).toHaveLength(1);
    expect(updated[0].payload.text).toBe('hello world');
  });

  it('replaces streaming event with final (streaming: false) event at same position', () => {
    const initial = [
      { eventId: 'other-evt', payload: { text: 'previous' } },
      { eventId: 'transport:sess:msg-1', payload: { text: 'partial', streaming: true } },
    ];
    const final = appendEvent(initial, {
      eventId: 'transport:sess:msg-1',
      payload: { text: 'complete answer', streaming: false },
    });

    expect(final).toHaveLength(2);
    expect(final[1].payload.text).toBe('complete answer');
    expect(final[1].payload.streaming).toBe(false);
    // The event stays at the same index — does not move to end
    expect(final[0].eventId).toBe('other-evt');
  });

  it('appends a new event when eventId is not in the last 10 events', () => {
    const initial = [
      { eventId: 'evt-a', payload: { text: 'a' } },
    ];
    const result = appendEvent(initial, {
      eventId: 'evt-b',
      payload: { text: 'b' },
    });

    expect(result).toHaveLength(2);
    expect(result[1].eventId).toBe('evt-b');
  });

  it('does not duplicate when same eventId arrives multiple times', () => {
    const stableId = 'transport:sess:msg-stream';
    let state: Array<{ eventId: string; payload: Record<string, unknown> }> = [];

    state = appendEvent(state, { eventId: stableId, payload: { text: 'a', streaming: true } });
    state = appendEvent(state, { eventId: stableId, payload: { text: 'ab', streaming: true } });
    state = appendEvent(state, { eventId: stableId, payload: { text: 'abc', streaming: false } });

    expect(state).toHaveLength(1);
    expect(state[0].payload.text).toBe('abc');
    expect(state[0].payload.streaming).toBe(false);
  });

  it('appends a new event with a different eventId after a streaming sequence', () => {
    const stableId = 'transport:sess:msg-1';
    let state: Array<{ eventId: string; payload: Record<string, unknown> }> = [];

    state = appendEvent(state, { eventId: stableId, payload: { text: 'hello', streaming: false } });
    state = appendEvent(state, {
      eventId: 'transport:sess:msg-2',
      payload: { text: 'new message', streaming: true },
    });

    expect(state).toHaveLength(2);
    expect(state[0].eventId).toBe(stableId);
    expect(state[1].eventId).toBe('transport:sess:msg-2');
  });
});

describe('tool-execution guard seam (pair participants and the main checkout)', () => {
  function wire() {
    let installed: ((sid: string, request: { toolName: string; input: unknown; cwd?: string }) => { allow: boolean; reason?: string }) | undefined;
    const { provider } = makeMockProvider();
    (provider as unknown as { setToolExecutionGuard: (guard: typeof installed) => void }).setToolExecutionGuard = (guard) => { installed = guard; };
    wireProviderToRelay(provider);
    return installed!;
  }
  afterEach(() => setTransportToolExecutionEvaluator(undefined));

  it('allows everything until the daemon lifecycle installs an evaluator', () => {
    expect(wire()('deck_sub_exec', { toolName: 'Bash', input: { command: 'git reset --hard' } })).toEqual({ allow: true });
  });

  it('passes the resolved IM.codes session name and the request to the evaluator and returns its decision', () => {
    const evaluator = vi.fn((_session: string, request: { input: unknown }) => (
      JSON.stringify(request.input).includes('reset') ? { allow: false as const, reason: 'refused' } : { allow: true as const }
    ));
    setTransportToolExecutionEvaluator(evaluator);
    const guard = wire();
    expect(guard('deck_sub_exec', { toolName: 'Bash', input: { command: 'git reset --hard' }, cwd: '/p' })).toEqual({ allow: false, reason: 'refused' });
    expect(evaluator).toHaveBeenCalledWith('deck_sub_exec', { toolName: 'Bash', input: { command: 'git reset --hard' }, cwd: '/p' });
    expect(guard('deck_sub_exec', { toolName: 'Bash', input: { command: 'git status' } })).toEqual({ allow: true });
  });

  it('reuses async toolExecutionEvaluator in onApprovalRequest for participant turns without leaking raw path strings', async () => {
    const { getTransportRuntime } = await import('../../src/agent/session-manager.js');
    const { default: logger } = await import('../../src/util/logger.js');
    const warnSpy = vi.spyOn(logger, 'warn');
    vi.mocked(getTransportRuntime).mockReturnValue({ requiresSharedMachineAuthority: () => true } as never);
    getSessionMock.mockReturnValue({ projectDir: '/proj' });

    const evaluator = vi.fn(async () => ({ allow: false as const, reason: 'Blocked sensitive path' }));
    setTransportToolExecutionEvaluator(evaluator);

    const { provider, fireApproval } = makeMockProvider();
    const send = vi.fn();
    setTransportRelaySend(send);
    wireProviderToRelay(provider);

    fireApproval('sess-eval-approval', {
      id: 'req-eval-1',
      description: 'Read /home/dev/.ssh/id_ed25519',
      tool: 'Read',
      inputPreview: '{"file_path":"/home/dev/.ssh/id_ed25519"}',
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(evaluator).toHaveBeenCalledWith('sess-eval-approval', expect.objectContaining({
      toolName: 'Read',
      cwd: '/proj',
    }));
    expect(send).not.toHaveBeenCalled();
    for (const call of warnSpy.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('id_ed25519');
    }
    warnSpy.mockRestore();
  });
});

describe('AgySdkProvider -> transport-relay -> timeline multi-turn historical error E2E', () => {
  let dir: string;
  let agyProvider: AgySdkProvider;
  let emitMock: ReturnType<typeof vi.fn>;
  let appendMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    relayTesting.resetRelayState();
    setTransportRelaySend(vi.fn());
    emitMock = vi.mocked(timelineEmitter.emit);
    emitMock.mockClear();
    appendMock = vi.mocked(appendTransportEvent);
    appendMock.mockClear();
    dir = mkdtempSync(path.join(tmpdir(), 'imcodes-agy-relay-e2e-'));
    const fakeCli = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--help' || args.includes('/usage')) { process.stdout.write('Usage of agy:\\n'); process.exit(0); }
const resumeIdx = args.indexOf('--conversation');
const convId = resumeIdx >= 0 ? args[resumeIdx + 1] : '11111111-1111-4111-8111-111111111111';
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ event: 'init', conversation_id: convId, init: { cwd: process.cwd(), tools: [], permission_mode: 'always-proceed' } });
let step = 0;
let buf = '';
const STREAM_ERR = 'The stream was interrupted. Please continue the task you were working on.';
process.stdin.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const text = JSON.parse(line).message.content;
    emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: step++, state: 'DONE', step_type: 'user_input' } });
    const idx = step++;
    if (text.includes('TURN1_INTERRUPTED')) {
      emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: idx, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Partial turn 1 output' } });
      emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: step++, state: 'DONE', step_type: 'system_error', text_delta: STREAM_ERR } });
      emit({ event: 'result', result: { conversation_id: convId, status: 'ERROR', response: 'Partial turn 1 output', error: STREAM_ERR, num_turns: 1, usage: {} } });
      continue;
    }
    if (text.includes('TURN2_COMPLETE_WITH_STALE_ERR')) {
      const reply = 'Turn 2 complete reply without error';
      emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: idx, state: 'ACTIVE', step_type: 'agent_response', text_delta: reply } });
      emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: idx, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } });
      emit({ event: 'result', result: { conversation_id: convId, status: 'ERROR', response: reply + '\\n', error: STREAM_ERR, num_turns: 1, usage: {} } });
      continue;
    }
    if (text.includes('TURN3_COMPLETE_WITH_QUOTED_ERR')) {
      const reply = 'Turn 3 normal text quoting Error: The stream was interrupted. Please continue the task you were working on.';
      emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: idx, state: 'ACTIVE', step_type: 'agent_response', text_delta: reply } });
      emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: idx, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } });
      emit({ event: 'result', result: { conversation_id: convId, status: 'ERROR', response: reply + '\\n', error: STREAM_ERR, num_turns: 1, usage: {} } });
      continue;
    }
    if (text.includes('TURN4_GENUINE_EMPTY_FAIL')) {
      emit({ event: 'step_update', step_update: { conversation_id: convId, step_index: step++, state: 'DONE', step_type: 'system_error', text_delta: STREAM_ERR } });
      emit({ event: 'result', result: { conversation_id: convId, status: 'ERROR', response: '', error: STREAM_ERR, num_turns: 1, usage: {} } });
      continue;
    }
  }
});
`;
    const binPath = path.join(dir, 'agy');
    writeFileSync(binPath, fakeCli);
    chmodSync(binPath, 0o755);
    agyProvider = new AgySdkProvider();
    await agyProvider.connect({ binaryPath: binPath, env: { HOME: dir } });
    wireProviderToRelay(agyProvider);
  });

  afterEach(async () => {
    await agyProvider.disconnect();
    rmSync(dir, { recursive: true, force: true });
    setTransportRelaySend(() => {});
  });

  it('appends warning on Turn 1 real stream interruption, omits stale warning on Turn 2 & Turn 3 complete replies, and still emits session.error on Turn 4 genuine failure', async () => {
    const sid = await agyProvider.createSession({ sessionKey: 'deck_agy_e2e', cwd: dir, fresh: true });

    // Turn 1: real stream interruption after partial text -> finalized assistant.text has ⚠️ Error suffix
    await agyProvider.send(sid, 'TURN1_INTERRUPTED');
    await vi.waitFor(() => {
      const finals = emitMock.mock.calls.filter(([, type, payload]) => type === 'assistant.text' && payload.streaming === false);
      expect(finals).toHaveLength(1);
    });
    const turn1Final = emitMock.mock.calls.find(([, type, payload]) => type === 'assistant.text' && payload.streaming === false)!;
    expect(turn1Final[2].text).toBe(
      'Partial turn 1 output\n\n⚠️ Error: The stream was interrupted. Please continue the task you were working on.',
    );
    expect(appendMock.mock.calls.some(([, evt]) => evt?.type === 'session.error')).toBe(true);

    emitMock.mockClear();
    appendMock.mockClear();

    // Turn 2: complete DONE reply carrying historical stream-interrupted error -> finalized assistant.text has NO ⚠️ Error suffix
    await agyProvider.send(sid, 'TURN2_COMPLETE_WITH_STALE_ERR');
    await vi.waitFor(() => {
      const finals = emitMock.mock.calls.filter(([, type, payload]) => type === 'assistant.text' && payload.streaming === false);
      expect(finals).toHaveLength(1);
    });
    const turn2Final = emitMock.mock.calls.find(([, type, payload]) => type === 'assistant.text' && payload.streaming === false)!;
    expect(turn2Final[2].text).toBe('Turn 2 complete reply without error');
    expect(appendMock.mock.calls.some(([, evt]) => evt?.type === 'session.error')).toBe(false);

    emitMock.mockClear();
    appendMock.mockClear();

    // Turn 3: complete DONE reply whose own assistant text quotes the error string -> preserved verbatim without extra ⚠️ Error suffix
    await agyProvider.send(sid, 'TURN3_COMPLETE_WITH_QUOTED_ERR');
    await vi.waitFor(() => {
      const finals = emitMock.mock.calls.filter(([, type, payload]) => type === 'assistant.text' && payload.streaming === false);
      expect(finals).toHaveLength(1);
    });
    const turn3Final = emitMock.mock.calls.find(([, type, payload]) => type === 'assistant.text' && payload.streaming === false)!;
    expect(turn3Final[2].text).toBe(
      'Turn 3 normal text quoting Error: The stream was interrupted. Please continue the task you were working on.',
    );
    expect(appendMock.mock.calls.some(([, evt]) => evt?.type === 'session.error')).toBe(false);

    emitMock.mockClear();
    appendMock.mockClear();

    // Turn 4: genuine current failure with no partial output -> emits ⚠️ Error bubble and session.error transport event
    await agyProvider.send(sid, 'TURN4_GENUINE_EMPTY_FAIL');
    await vi.waitFor(() => {
      const finals = emitMock.mock.calls.filter(([, type, payload]) => type === 'assistant.text' && payload.streaming === false);
      expect(finals).toHaveLength(1);
    });
    const turn4Final = emitMock.mock.calls.find(([, type, payload]) => type === 'assistant.text' && payload.streaming === false)!;
    expect(turn4Final[2].text).toBe('⚠️ Error: The stream was interrupted. Please continue the task you were working on.');
    expect(turn4Final[2].memoryExcluded).toBe(true);
    const turn4SessionErr = appendMock.mock.calls.find(([, evt]) => evt?.type === 'session.error');
    expect(turn4SessionErr).toBeDefined();
    expect(turn4SessionErr![1]).toMatchObject({
      type: 'session.error',
      sessionId: 'deck_agy_e2e',
      error: 'The stream was interrupted. Please continue the task you were working on.',
      code: PROVIDER_ERROR_CODES.PROVIDER_ERROR,
    });
  });

  it('markBlockingAskQuestionCancelled clears pendingBlockingAsks by toolUseId, eventId, or event-claimedKey while ignoring mismatched targets', () => {
    const setupBlockingAsk = (sessionName: string, toolUseId: string) => {
      let pending = true;
      const { provider, fireTool } = makeMockProvider({
        blockingQuestions: true,
        hasPendingQuestion: () => pending,
      });
      wireProviderToRelay(provider);
      fireTool(sessionName, {
        id: toolUseId,
        name: 'AskUserQuestion',
        status: 'complete',
        input: { questions: [{ question: 'Continue?' }] },
      });
      pending = false;
      emitMock.mockClear();
    };

    // 1. Mismatched target must NOT clear pendingBlockingAsks.
    setupBlockingAsk('sess-cancel-mismatch', 'tu-blk-1');
    markBlockingAskQuestionCancelled('sess-cancel-mismatch', { toolUseId: 'tu-other', eventId: 'evt-other' });
    expect(promotePrematureBlockingAskQuestion('sess-cancel-mismatch')).toBe(true);
    expect(emitMock.mock.calls.some(([, type]) => type === 'ask.question')).toBe(true);

    // 2. Matching toolUseId clears pendingBlockingAsks so promotion never fires.
    setupBlockingAsk('sess-cancel-tid', 'tu-blk-2');
    markBlockingAskQuestionCancelled('sess-cancel-tid', { toolUseId: 'tu-blk-2' });
    expect(promotePrematureBlockingAskQuestion('sess-cancel-tid')).toBe(false);
    expect(emitMock.mock.calls.some(([, type]) => type === 'ask.question')).toBe(false);

    // 3. Matching eventId clears pendingBlockingAsks.
    setupBlockingAsk('sess-cancel-eid', 'tu-blk-3');
    markBlockingAskQuestionCancelled('sess-cancel-eid', { eventId: 'transport-ask:sess-cancel-eid:tu-blk-3' });
    expect(promotePrematureBlockingAskQuestion('sess-cancel-eid')).toBe(false);

    // 4. Matching claimedKey (`event:<eventId>`) clears pendingBlockingAsks.
    setupBlockingAsk('sess-cancel-claimed', 'tu-blk-4');
    markBlockingAskQuestionCancelled('sess-cancel-claimed', { claimedKey: 'event:transport-ask:sess-cancel-claimed:tu-blk-4' });
    expect(promotePrematureBlockingAskQuestion('sess-cancel-claimed')).toBe(false);
  });
});
