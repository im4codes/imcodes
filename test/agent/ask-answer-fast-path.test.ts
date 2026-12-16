import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import { AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES, AGENT_DELEGATION_NOTIFICATION_RESULTS } from '../../shared/agent-delegation.js';
import { MEMORY_MCP_SEND_DELIVERY_MODES } from '../../shared/memory-mcp-contracts.js';
import type { ProviderError, ProviderStatusUpdate, ProviderUsageUpdate, ToolCallEvent, TransportProvider } from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';

const emit = vi.hoisted(() => vi.fn());
vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit } }));
vi.mock('../../src/context/memory-search.js', () => ({ searchLocalMemory: vi.fn(), searchLocalMemorySemantic: vi.fn().mockResolvedValue({ items: [], stats: {} }) }));

function makeProvider(): TransportProvider {
  return {
    id: 'test-transport', connectionMode: 'persistent', sessionOwnership: 'provider',
    capabilities: { streaming: true, toolCalling: false, approval: false, sessionRestore: false, multiTurn: true, attachments: false, contextSupport: 'full-normalized-context-injection' },
    connect: vi.fn(), disconnect: vi.fn(), send: vi.fn(), cancel: vi.fn(),
    createSession: vi.fn().mockResolvedValue('provider-session-1'), endSession: vi.fn(),
    onDelta: (_cb: (s: string, d: MessageDelta) => void) => () => undefined,
    onComplete: (_cb: (s: string, m: AgentMessage) => void) => () => undefined,
    onError: (_cb: (s: string, e: ProviderError) => void) => () => undefined,
    onApprovalRequest: () => undefined,
    onStatus: (_cb: (s: string, st: ProviderStatusUpdate) => void) => () => undefined,
    onUsage: (_cb: (s: string, u: ProviderUsageUpdate) => void) => () => undefined,
    onToolCall: (_cb: (s: string, t: ToolCallEvent) => void) => () => undefined,
    respondApproval: vi.fn().mockResolvedValue(undefined),
  } as TransportProvider;
}
const until = async (fn: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await new Promise((r) => setTimeout(r, 5)); } };

describe('ask.answer fallback path (front queue + cancel) with the real runtime', () => {
  let toolCb: ((s: string, t: ToolCallEvent) => void) | null = null;
  let completeCb: ((s: string, m: AgentMessage) => void) | null = null;

  beforeEach(() => { resetTransportQueueStoreForTests(); resetContextStoreClientForTests(); emit.mockReset(); toolCb = null; completeCb = null; });
  afterEach(() => { resetTransportQueueStoreForTests(); resetContextStoreClientForTests(); });

  it('defers automated external append while ask_question is running, delivers human ask.answer first on confirm, and drains deferred notice in FIFO', async () => {
    const provider = {
      ...makeProvider(),
      onToolCall: (cb: (s: string, t: ToolCallEvent) => void) => { toolCb = cb; return () => { toolCb = null; }; },
      onComplete: (cb: (s: string, m: AgentMessage) => void) => { completeCb = cb; return () => { completeCb = null; }; },
    } as TransportProvider;
    const runtime = new TransportSessionRuntime(provider, 'deck_cd_brain_repro');
    await runtime.initialize({ sessionKey: 'deck_cd_brain_repro' } as never);
    const send = provider.send as ReturnType<typeof vi.fn>;
    const cancel = provider.cancel as ReturnType<typeof vi.fn>;

    // 1. Brain starts turn 1 and invokes ask_question
    expect(runtime.send('check status')).toBe('sent');
    await until(() => send.mock.calls.length >= 1);
    toolCb?.('provider-session-1', { id: 'ask-repro-1', name: 'ask_question', status: 'running', input: { question: 'Approve?' } });
    expect(runtime.hasPendingAskQuestion()).toBe(true);

    // 2. Automated daemon notice arrives mid-question: must queue, NEVER cancel or hijack turn 1
    await expect(
      runtime.appendExternalMessageToActiveTurn('[IM.codes task tsk_77cd8cebd3] At READY_FOR_AUDIT', 'pair-notice-1'),
    ).resolves.toBe('queued');
    expect(cancel).not.toHaveBeenCalled();
    expect(send.mock.calls).toHaveLength(1);

    // 3. Human clicks answer in UI: front-queues answer with askAnswer:true + cancels paused turn -> human answer dispatches BEFORE daemon notice
    expect(runtime.send('PICKED-CONFIRM', 'human-ans-1', undefined, undefined, { queuePlacement: 'front', askAnswer: true })).toBe('queued');
    await runtime.cancel();
    await until(() => send.mock.calls.length >= 2);
    expect(send.mock.calls).toHaveLength(2);
    expect(JSON.stringify(send.mock.calls[1])).toContain('PICKED-CONFIRM');
    expect(JSON.stringify(send.mock.calls[1])).not.toContain('At READY_FOR_AUDIT');

    // 4. After turn 2 completes, deferred daemon notice drains automatically with zero loss
    completeCb?.('provider-session-1', { id: 'm2', role: 'assistant', text: 'Confirmed.', timestamp: Date.now() } as AgentMessage);
    await until(() => send.mock.calls.length >= 3);
    expect(send.mock.calls).toHaveLength(3);
    expect(JSON.stringify(send.mock.calls[2])).toContain('At READY_FOR_AUDIT');
  });

  it('delivers the answer as the next turn while the active turn is paused on the question', async () => {
    const provider = makeProvider();
    const runtime = new TransportSessionRuntime(provider, 'deck_ask_probe');
    await runtime.initialize({ sessionKey: 'deck_ask_probe' } as never);
    const send = provider.send as ReturnType<typeof vi.fn>;
    expect(runtime.send('start the work')).toBe('sent');
    await until(() => send.mock.calls.length >= 1);
    expect(send.mock.calls).toHaveLength(1); // turn is now "paused" (never completes)

    const result = runtime.send('PICKED-B', undefined, undefined, undefined, { queuePlacement: 'front' });
    expect(result).toBe('queued');
    await runtime.cancel();
    await until(() => send.mock.calls.length >= 2);

    expect(send.mock.calls).toHaveLength(2);
    expect(JSON.stringify(send.mock.calls[1])).toContain('PICKED-B');
  });

  it('does not drop an answer whose text equals the text already sent this turn (Yes / 是 / 继续)', async () => {
    const provider = makeProvider();
    const runtime = new TransportSessionRuntime(provider, 'deck_ask_probe2');
    await runtime.initialize({ sessionKey: 'deck_ask_probe2' } as never);
    const send = provider.send as ReturnType<typeof vi.fn>;
    expect(runtime.send('Yes')).toBe('sent');
    await until(() => send.mock.calls.length >= 1);
    expect(runtime.send('Yes', undefined, undefined, undefined, { queuePlacement: 'front' })).toBe('queued');
    await runtime.cancel();
    await until(() => send.mock.calls.length >= 2);
    expect(send.mock.calls).toHaveLength(2);
  });

  it('non-blocking AG-style provider: defers external APPEND behind hasPendingQuestion, delivers askAnswer:true immediately, allows idle manual human preempt, and drains deferred FIFO on question resolution', async () => {
    let pendingNativeQ = false;
    const notifyActiveDelegation = vi.fn().mockResolvedValue(AGENT_DELEGATION_NOTIFICATION_RESULTS.DELIVERED);
    const provider = {
      ...makeProvider(),
      id: 'agy-sdk',
      capabilities: {
        ...makeProvider().capabilities,
        activeDelegationNotification: AGENT_DELEGATION_ACTIVE_NOTIFICATION_MODES.NATIVE,
      },
      hasPendingQuestion: vi.fn(() => pendingNativeQ),
      notifyActiveDelegation,
      onToolCall: (cb: (s: string, t: ToolCallEvent) => void) => { toolCb = cb; return () => { toolCb = null; }; },
      onComplete: (cb: (s: string, m: AgentMessage) => void) => { completeCb = cb; return () => { completeCb = null; }; },
    } as unknown as TransportProvider;

    const runtime = new TransportSessionRuntime(provider, 'deck_agy_ask_fast');
    await runtime.initialize({ sessionKey: 'deck_agy_ask_fast' } as never);
    const send = provider.send as ReturnType<typeof vi.fn>;

    // 1. Initial turn settles idle, leaving a non-blocking native ask_question open.
    expect(runtime.send('initial turn', 't-init')).toBe('sent');
    await until(() => send.mock.calls.length >= 1);
    pendingNativeQ = true;
    completeCb?.('provider-session-1', { id: 'm-init', role: 'assistant', text: 'Need answer', timestamp: Date.now() } as AgentMessage);
    await until(() => runtime.getStatus() === 'idle');
    expect(runtime.hasPendingAskQuestion()).toBe(true);

    // 2. External/cron APPEND must defer into FIFO instead of calling notifyActiveDelegation or dispatching.
    await expect(
      runtime.appendExternalMessageToActiveTurn('[长任务巡检] periodic check', 'cron-msg-1'),
    ).resolves.toBe('queued');
    expect(notifyActiveDelegation).not.toHaveBeenCalled();
    expect(send.mock.calls).toHaveLength(1);

    // 3. cachedAsyncPrompt-style ask.answer (askAnswer:true + deliveryMode:'append') dispatches immediately.
    expect(runtime.send('Option A', 'ask-ans-cached', undefined, undefined, {
      providerText: 'Answer to your earlier question(s):\nChoose?\n\nOption A',
      timelineCommitted: true,
      askAnswer: true,
      askToolUseId: 'call_ag_1',
      askAnswerCommandId: 'ask-ans-cached',
      deliveryMode: MEMORY_MCP_SEND_DELIVERY_MODES.APPEND,
    })).toBe('sent');
    await until(() => send.mock.calls.length >= 2);
    expect(JSON.stringify(send.mock.calls[1])).toContain('Option A');

    // 4. Question resolves when ask.answer completes -> deferred cron FIFO drains automatically!
    pendingNativeQ = false;
    completeCb?.('provider-session-1', { id: 'm-ans', role: 'assistant', text: 'Done', timestamp: Date.now() } as AgentMessage);
    await until(() => send.mock.calls.length >= 3);
    expect(JSON.stringify(send.mock.calls[2])).toContain('periodic check');
    completeCb?.('provider-session-1', { id: 'm-cron', role: 'assistant', text: 'Checked', timestamp: Date.now() } as AgentMessage);
    await until(() => runtime.getStatus() === 'idle');

    // 5. Direct manual human chat message when idle on open non-blocking ask_question sends immediately without stalling.
    pendingNativeQ = true;
    expect(runtime.send('ignore question and do Y', 'manual-human-1')).toBe('sent');
    await until(() => send.mock.calls.length >= 4);
    expect(JSON.stringify(send.mock.calls[3])).toContain('ignore question and do Y');
  });
});
