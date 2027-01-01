import { afterEach, describe, expect, it, vi } from 'vitest';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import {
  PROVIDER_ERROR_CODES,
  type ProviderCapabilities,
  type ProviderStatusUpdate,
  type SessionConfig,
  type ToolCallEvent,
  type TransportProvider,
} from '../../src/agent/transport-provider.js';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import type { CrossVendorHandoffPack } from '../../shared/cross-vendor-handoff.js';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';

const timelineStoreReadByTypesMock = vi.hoisted(() => vi.fn());
const timelinePoolEnabledMock = vi.hoisted(() => vi.fn(() => false));
const liveUsageMock = vi.hoisted(() => ({ current: null as TimelineEvent | null, epoch: 2 }));
const sessionStoreMock = vi.hoisted(() => new Map<string, any>());

vi.mock('../../src/daemon/timeline-store.js', () => ({
  timelineStore: {
    readByTypesPreferred: timelineStoreReadByTypesMock,
    append: vi.fn(),
    cleanup: vi.fn(),
    truncateAll: vi.fn(),
    readPreferred: vi.fn(async () => []),
  },
}));

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: {
    get epoch() { return liveUsageMock.epoch; },
    emit: vi.fn(),
    forgetSession: vi.fn(),
    getBufferedEvents: vi.fn(() => []),
    getLatestLiveUsageEvent: vi.fn(() => liveUsageMock.current),
  },
}));

vi.mock('../../src/daemon/timeline-history-pool.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/daemon/timeline-history-pool.js')>()),
  shouldUseTimelineHistoryWorkerPool: () => timelinePoolEnabledMock(),
}));

vi.mock('../../src/store/session-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/store/session-store.js')>()),
  getSession: (name: string) => sessionStoreMock.get(name),
}));

const { handleWebCommand } = await import('../../src/daemon/command-handler.js');

function makeTransportHarness() {
  const deltaCbs = new Set<(sid: string, d: MessageDelta) => void>();
  const completeCbs = new Set<(sid: string, m: AgentMessage) => void>();
  const errorCbs = new Set<(sid: string, e: { code: string; message: string; recoverable: boolean }) => void>();
  const statusCbs = new Set<(sid: string, s: ProviderStatusUpdate) => void>();
  const toolCbs = new Set<(sid: string, t: ToolCallEvent) => void>();
  const sentContexts: Array<{ message: string; messagePreamble?: string }> = [];

  const capabilities: ProviderCapabilities = {
    streaming: true,
    toolCalling: true,
    approval: false,
    sessionRestore: true,
    multiTurn: true,
    attachments: false,
  };

  const provider: TransportProvider = {
    id: 'agy-sdk',
    connectionMode: 'local-sdk',
    sessionOwnership: 'provider',
    capabilities,
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    createSession: vi.fn(async () => 'agy-r2-sess'),
    endSession: vi.fn(async () => {}),
    send: vi.fn(async (_sid, payload) => {
      const text = typeof payload === 'string'
        ? payload
        : JSON.stringify(payload);
      sentContexts.push({
        message: text,
        messagePreamble: typeof payload === 'string'
          ? payload
          : (payload as { messagePreamble?: string } | undefined)?.messagePreamble,
      });
    }),
    cancel: vi.fn(async () => {}),
    onDelta: (cb) => { deltaCbs.add(cb); return () => deltaCbs.delete(cb); },
    onComplete: (cb) => { completeCbs.add(cb); return () => completeCbs.delete(cb); },
    onError: (cb) => { errorCbs.add(cb); return () => errorCbs.delete(cb); },
    onStatus: (cb) => { statusCbs.add(cb); return () => statusCbs.delete(cb); },
    onToolCall: (cb) => { toolCbs.add(cb); return () => toolCbs.delete(cb); },
    onApprovalRequest: () => () => {},
  };

  return {
    provider,
    sentContexts,
    complete: (text: string) => {
      for (const cb of completeCbs) {
        cb('agy-r2-sess', { id: `m-${Math.random()}`, role: 'assistant', content: text, timestamp: Date.now() });
      }
    },
    error: () => {
      for (const cb of errorCbs) {
        cb('agy-r2-sess', { code: PROVIDER_ERROR_CODES.PROVIDER_ERROR, message: 'err', recoverable: true });
      }
    },
  };
}

describe('AGY watchdog handoff fallback note race handling', () => {
  let runtime: TransportSessionRuntime | undefined;

  afterEach(async () => {
    if (runtime) {
      await runtime.kill().catch(() => {});
      runtime = undefined;
    }
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    vi.restoreAllMocks();
  });

  it('delivers fallback recovery note when first message outraces a slow handoff pack and suppresses duplicate note from late pack', async () => {
    const h = makeTransportHarness();
    const sessionName = 'deck_agy_r2_slow_pack_brain';
    runtime = new TransportSessionRuntime(h.provider, sessionName);
    const config: SessionConfig = { sessionKey: sessionName };
    await runtime.initialize(config);

    const note = 'Watchdog recovery note: the previous conversation stalled and was handed off after 12 minute(s) without output.';
    let resolvePack!: (pack: CrossVendorHandoffPack | undefined) => void;
    const slowPack = new Promise<CrossVendorHandoffPack | undefined>((resolve) => { resolvePack = resolve; });
    const consumed = vi.fn();

    runtime.setPendingHandoffReady(slowPack, 20);
    runtime.setPendingHandoffFallbackNote(note);
    runtime.setPendingHandoffConsumedHandler(consumed);

    expect(runtime.send('first queued msg', 'r2-msg-1')).toBe('sent');
    await vi.waitFor(() => expect(h.sentContexts).toHaveLength(1), { timeout: 2_000 });
    expect(h.sentContexts[0]!.messagePreamble).toContain(note);
    expect(consumed).not.toHaveBeenCalled();
    h.complete('done-1');

    // Late pack resolves AFTER turn 1 already carried the fallback note.
    const latePack: CrossVendorHandoffPack = {
      text: `Prior context summary\n\n${note}`,
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: { epoch: 2, seq: 5, ts: 500 },
      createdAt: 600,
      tokenCount: 20,
    };
    resolvePack(latePack);
    runtime.setPendingHandoff(latePack);
    await new Promise((r) => setTimeout(r, 15));

    expect(runtime.send('second msg', 'r2-msg-2')).toBe('sent');
    await vi.waitFor(() => expect(h.sentContexts).toHaveLength(2), { timeout: 2_000 });
    expect(h.sentContexts[1]!.messagePreamble).toContain('Prior context summary');
    expect(h.sentContexts[1]!.messagePreamble).not.toContain(note);
    expect(consumed).toHaveBeenCalledTimes(1);
    h.complete('done-2');
  });

  it('drops and consumes a late note-only pack after the fallback note was already delivered', async () => {
    const h = makeTransportHarness();
    const sessionName = 'deck_agy_r2_note_only_brain';
    runtime = new TransportSessionRuntime(h.provider, sessionName);
    await runtime.initialize({ sessionKey: sessionName });

    const note = 'Watchdog recovery note: stalled after 12 minute(s).';
    let resolvePack!: (pack: CrossVendorHandoffPack | undefined) => void;
    const slowPack = new Promise<CrossVendorHandoffPack | undefined>((resolve) => { resolvePack = resolve; });
    const consumed = vi.fn();

    runtime.setPendingHandoffReady(slowPack, 20);
    runtime.setPendingHandoffFallbackNote(note);
    runtime.setPendingHandoffConsumedHandler(consumed);

    expect(runtime.send('first msg', 'r2-note-1')).toBe('sent');
    await vi.waitFor(() => expect(h.sentContexts).toHaveLength(1), { timeout: 2_000 });
    expect(h.sentContexts[0]!.messagePreamble).toContain(note);
    h.complete('done-1');

    const noteOnlyPack: CrossVendorHandoffPack = {
      text: note,
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: { epoch: 2, seq: 0, ts: 500 },
      createdAt: 600,
      tokenCount: 10,
    };
    resolvePack(noteOnlyPack);
    runtime.setPendingHandoff(noteOnlyPack);
    await new Promise((r) => setTimeout(r, 15));

    expect(runtime.send('second msg', 'r2-note-2')).toBe('sent');
    await vi.waitFor(() => expect(h.sentContexts).toHaveLength(2), { timeout: 2_000 });
    expect(h.sentContexts[1]!.messagePreamble ?? '').not.toContain(note);
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(runtime.hasPendingHandoff()).toBe(false);
    h.complete('done-2');
  });

  it('preserves a late full pack that arrives while a fallback-note turn is in flight before provider acceptance', async () => {
    const h = makeTransportHarness();
    const sessionName = 'deck_agy_r3_inflight_pack_brain';
    runtime = new TransportSessionRuntime(h.provider, sessionName);
    await runtime.initialize({ sessionKey: sessionName });

    const note = 'Watchdog recovery note: stalled after 12 minute(s) without output.';
    let resolvePack!: (pack: CrossVendorHandoffPack | undefined) => void;
    const slowPack = new Promise<CrossVendorHandoffPack | undefined>((resolve) => { resolvePack = resolve; });
    const consumed = vi.fn();
    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => { releaseFirstSend = resolve; });

    const originalSend = h.provider.send;
    vi.spyOn(h.provider, 'send').mockImplementation(async (sid, payload) => {
      await originalSend(sid, payload);
      if (h.sentContexts.length === 1) await firstSendGate;
    });

    runtime.setPendingHandoffReady(slowPack, 20);
    runtime.setPendingHandoffFallbackNote(note);
    runtime.setPendingHandoffConsumedHandler(consumed);

    expect(runtime.send('first msg', 'r3-inflight-1')).toBe('sent');
    await vi.waitFor(() => expect(h.sentContexts).toHaveLength(1), { timeout: 2_000 });
    expect(h.sentContexts[0]!.messagePreamble).toContain(note);
    expect(h.sentContexts[0]!.messagePreamble).not.toContain('Prior context summary');

    // Full pack arrives AFTER turn 1 rendered the fallback note, BEFORE turn 1 send resolves.
    const latePack: CrossVendorHandoffPack = {
      text: `Prior context summary\n\n${note}`,
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: { epoch: 2, seq: 7, ts: 700 },
      createdAt: 800,
      tokenCount: 24,
    };
    resolvePack(latePack);
    runtime.setPendingHandoff(latePack);

    // Release turn 1 provider acceptance — must NOT consume the unsent latePack.
    releaseFirstSend();
    await new Promise((r) => setTimeout(r, 20));
    expect(consumed).toHaveBeenCalledTimes(0);
    expect(runtime.hasPendingHandoff()).toBe(true);
    h.complete('done-1');

    // Turn 2 must deliver the preserved summary without duplicating the note, and only then consume.
    expect(runtime.send('second msg', 'r3-inflight-2')).toBe('sent');
    await vi.waitFor(() => expect(h.sentContexts).toHaveLength(2), { timeout: 2_000 });
    expect(h.sentContexts[1]!.messagePreamble).toContain('Prior context summary');
    expect(h.sentContexts[1]!.messagePreamble).not.toContain(note);
    await vi.waitFor(() => expect(consumed).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    expect(runtime.hasPendingHandoff()).toBe(false);
    h.complete('done-2');
  });

  it('does not consume a newer pending pack that replaces an earlier pack while turn 1 is in flight', async () => {
    const h = makeTransportHarness();
    const sessionName = 'deck_agy_r3_replace_pack_brain';
    runtime = new TransportSessionRuntime(h.provider, sessionName);
    await runtime.initialize({ sessionKey: sessionName });

    const packA: CrossVendorHandoffPack = {
      text: 'Summary A',
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: { epoch: 2, seq: 1, ts: 100 },
      createdAt: 100,
      tokenCount: 5,
    };
    const packB: CrossVendorHandoffPack = {
      text: 'Summary B',
      sourceAgentType: 'agy-sdk',
      sourceRuntimeType: 'transport',
      cutoff: { epoch: 2, seq: 2, ts: 200 },
      createdAt: 200,
      tokenCount: 5,
    };
    const consumed = vi.fn();
    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => { releaseFirstSend = resolve; });

    const originalSend = h.provider.send;
    vi.spyOn(h.provider, 'send').mockImplementation(async (sid, payload) => {
      await originalSend(sid, payload);
      if (h.sentContexts.length === 1) await firstSendGate;
    });

    runtime.setPendingHandoff(packA);
    runtime.setPendingHandoffConsumedHandler(consumed);

    expect(runtime.send('first msg', 'r3-rep-1')).toBe('sent');
    await vi.waitFor(() => expect(h.sentContexts).toHaveLength(1), { timeout: 2_000 });
    expect(h.sentContexts[0]!.messagePreamble).toContain('Summary A');

    runtime.setPendingHandoff(packB);
    releaseFirstSend();
    await new Promise((r) => setTimeout(r, 20));
    expect(consumed).toHaveBeenCalledTimes(0);
    expect(runtime.hasPendingHandoff()).toBe(true);
    h.complete('done-1');

    expect(runtime.send('second msg', 'r3-rep-2')).toBe('sent');
    await vi.waitFor(() => expect(h.sentContexts).toHaveLength(2), { timeout: 2_000 });
    expect(h.sentContexts[1]!.messagePreamble).toContain('Summary B');
    await vi.waitFor(() => expect(consumed).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    h.complete('done-2');
  });
});

describe('timeline.history_request live usage isolation and empty-substantive overlay', () => {
  afterEach(() => {
    sessionStoreMock.clear();
    timelineStoreReadByTypesMock.mockReset();
    timelinePoolEnabledMock.mockReturnValue(false);
    liveUsageMock.current = null;
    liveUsageMock.epoch = 2;
  });

  it('blocks stale-epoch cursor requests from receiving current-epoch live usage while keeping concurrent latest requests isolated', async () => {
    const sessionName = 'deck_agy_r2_epoch_brain';
    sessionStoreMock.set(sessionName, { name: sessionName, agentType: 'agy-sdk', state: 'idle' });
    liveUsageMock.epoch = 2;
    liveUsageMock.current = {
      eventId: 'live-usage-ep2-s9',
      sessionId: sessionName,
      type: 'usage.update',
      epoch: 2,
      seq: 9,
      ts: 9_000,
      source: 'daemon',
      confidence: 'high',
      payload: { inputTokens: 126_000, contextWindow: 1_000_000, streaming: true },
    };

    const userMsg: TimelineEvent = {
      eventId: 'user-msg-1',
      sessionId: sessionName,
      type: 'user.message',
      epoch: 2,
      seq: 5,
      ts: 5_000,
      source: 'daemon',
      confidence: 'high',
      payload: { text: 'hello' },
    };
    const oldUsage: TimelineEvent = {
      eventId: 'reset-usage-1',
      sessionId: sessionName,
      type: 'usage.update',
      epoch: 2,
      seq: 6,
      ts: 6_000,
      source: 'daemon',
      confidence: 'high',
      payload: { inputTokens: 0, contextWindow: 1_000_000 },
    };

    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    timelineStoreReadByTypesMock.mockImplementation(async (_session: string, types: string[]) => {
      await gate;
      if (types.includes('user.message')) return [userMsg];
      if (types.includes('usage.update')) return [oldUsage];
      return [];
    });

    const responses = new Map<string, any>();
    const serverLink = {
      sendTimelineEvent: vi.fn(),
      send: vi.fn((msg: any) => {
        if (msg?.requestId) responses.set(msg.requestId, msg);
      }),
    } as any;

    void handleWebCommand({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      requestId: 'req-stale-epoch',
      sessionName,
      limit: 50,
      cursor: { direction: 'newer', epoch: 1, afterSeq: 10 },
    }, serverLink);
    void handleWebCommand({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      requestId: 'req-latest',
      sessionName,
      limit: 50,
    }, serverLink);

    releaseRead();
    await vi.waitFor(() => {
      expect(responses.has('req-stale-epoch')).toBe(true);
      expect(responses.has('req-latest')).toBe(true);
    }, { timeout: 2_000 });

    const staleEvents = (responses.get('req-stale-epoch')?.events ?? []) as TimelineEvent[];
    const latestEvents = (responses.get('req-latest')?.events ?? []) as TimelineEvent[];
    expect(staleEvents.some((e) => e.eventId === 'live-usage-ep2-s9')).toBe(false);
    expect(latestEvents.some((e) => e.eventId === 'live-usage-ep2-s9'), JSON.stringify(responses.get('req-latest'))).toBe(true);
  });

  it('returns a live usage.update on main-thread incremental afterSeq reconnect even when there are no new substantive events', async () => {
    const sessionName = 'deck_agy_r2_usage_only_brain';
    sessionStoreMock.set(sessionName, { name: sessionName, agentType: 'agy-sdk', state: 'idle' });
    liveUsageMock.epoch = 2;
    liveUsageMock.current = {
      eventId: 'live-usage-ep2-only-s9',
      sessionId: sessionName,
      type: 'usage.update',
      epoch: 2,
      seq: 9,
      ts: 9_000,
      source: 'daemon',
      confidence: 'high',
      payload: { inputTokens: 126_000, contextWindow: 1_000_000, streaming: true },
    };
    timelineStoreReadByTypesMock.mockResolvedValue([]);

    let response: any;
    const serverLink = {
      sendTimelineEvent: vi.fn(),
      send: vi.fn((msg: any) => { response = msg; }),
    } as any;

    void handleWebCommand({
      type: TIMELINE_MESSAGES.HISTORY_REQUEST,
      requestId: 'req-usage-only',
      sessionName,
      limit: 50,
      cursor: { direction: 'newer', epoch: 2, afterSeq: 8 },
    }, serverLink);

    await vi.waitFor(() => expect(response).toBeDefined(), { timeout: 2_000 });
    expect(response?.events, JSON.stringify(response)).toHaveLength(1);
    expect(response.events[0].eventId).toBe('live-usage-ep2-only-s9');
  });
});
