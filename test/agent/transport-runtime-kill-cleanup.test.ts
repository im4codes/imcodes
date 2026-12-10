import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, ToolCallEvent } from '../../shared/agent-message.js';
import type { ProviderError, TransportProvider } from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { getTransportQueueStore, resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';

const timelineEmitterEmitMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/daemon/timeline-emitter.js', () => ({
  timelineEmitter: { emit: timelineEmitterEmitMock },
}));

function makeProvider(overrides: Partial<TransportProvider> = {}): TransportProvider {
  let toolCb: ((sessionId: string, tool: ToolCallEvent) => void) | undefined;
  let errorCb: ((sessionId: string, err: ProviderError) => void) | undefined;
  const provider: TransportProvider = {
    id: 'test-kill-cleanup',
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
    send: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    createSession: vi.fn().mockResolvedValue('prov-sid-1'),
    endSession: vi.fn().mockResolvedValue(undefined),
    onDelta: () => () => undefined,
    onComplete: (_cb: (sessionId: string, msg: AgentMessage) => void) => () => undefined,
    onError: (cb) => { errorCb = cb; return () => undefined; },
    onApprovalRequest: () => undefined,
    onToolCall: (cb) => { toolCb = cb; return () => undefined; },
    ...overrides,
  };
  (provider as { __emitTool?: (sid: string, ev: ToolCallEvent) => void; __emitError?: (sid: string, err: ProviderError) => void }).__emitTool = (sid, ev) => toolCb?.(sid, ev);
  (provider as { __emitError?: (sid: string, err: ProviderError) => void }).__emitError = (sid, err) => errorCb?.(sid, err);
  return provider;
}

describe('TransportSessionRuntime.kill exception-safety cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetTransportQueueStoreForTests();
  });

  afterEach(() => {
    resetTransportQueueStoreForTests();
  });

  it('cleans up providerSessionId, activeTurn, open tools, timers, and pending queue even when endSession throws', async () => {
    const provider = makeProvider({
      endSession: vi.fn().mockRejectedValueOnce(new Error('provider endSession boom')),
    });
    const runtime = new TransportSessionRuntime(provider, 'deck_kill_end_fail');
    await runtime.initialize({ sessionKey: 'deck_kill_end_fail' });

    const firstStatus = runtime.send('active prompt', 'msg-1');
    expect(firstStatus).toBe('sent');
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(1));

    // Open a tool while active and queue a second message behind it
    (provider as unknown as { __emitTool: (sid: string, ev: ToolCallEvent) => void }).__emitTool('prov-sid-1', {
      id: 'tool-1',
      name: 'Bash',
      status: 'running',
    });
    const queuedStatus = runtime.send('queued follow-up', 'msg-2');
    expect(queuedStatus).toBe('queued');
    expect(runtime.pendingCount).toBe(1);
    const activeTurn = (runtime as unknown as { _activeTurn: { promise: Promise<unknown> } | null })._activeTurn;
    expect(activeTurn).not.toBeNull();
    const activeTurnRejected = expect(activeTurn!.promise).rejects.toMatchObject({ code: 'CANCELLED', message: 'Session killed' });

    await expect(runtime.kill()).rejects.toThrow('provider endSession boom');
    await activeTurnRejected;

    expect(runtime.providerSessionId).toBeNull();
    expect((runtime as unknown as { _activeTurn: unknown })._activeTurn).toBeNull();
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.pendingCount).toBe(0);
    expect(runtime.pendingMessages).toEqual([]);
    expect((runtime as unknown as { _sending: boolean })._sending).toBe(false);
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_kill_end_fail',
      'tool.result',
      expect.objectContaining({ toolCallId: 'tool-1', terminalReason: 'user_cancelled', terminalStatus: 'cancelled' }),
      expect.anything(),
    );
    expect(timelineEmitterEmitMock).toHaveBeenCalledWith(
      'deck_kill_end_fail',
      'transport.queue.reset',
      expect.objectContaining({ sessionName: 'deck_kill_end_fail' }),
      expect.anything(),
    );
    expect(getTransportQueueStore().readSnapshotSafely('deck_kill_end_fail', 'verify_cleared').pendingMessageEntries).toEqual([]);
  });

  it('cleans up local state while preserving SQLite transport queue when detachSession throws with preserveTransportQueue: true', async () => {
    const provider = makeProvider({
      detachSession: vi.fn().mockRejectedValueOnce(new Error('provider detachSession boom')),
    });
    const runtime = new TransportSessionRuntime(provider, 'deck_kill_detach_fail');
    await runtime.initialize({ sessionKey: 'deck_kill_detach_fail' });

    expect(runtime.send('first active', 'msg-a')).toBe('sent');
    await vi.waitFor(() => expect(provider.send).toHaveBeenCalledTimes(1));
    expect(runtime.send('second preserved', 'msg-b')).toBe('queued');

    const activeTurn = (runtime as unknown as { _activeTurn: { promise: Promise<unknown> } | null })._activeTurn;
    const activeTurnRejected = expect(activeTurn!.promise).rejects.toMatchObject({ code: 'CANCELLED', message: 'Session killed' });

    await expect(
      runtime.kill({ detachProviderSession: true, preserveTransportQueue: true }),
    ).rejects.toThrow('provider detachSession boom');
    await activeTurnRejected;

    expect(runtime.providerSessionId).toBeNull();
    expect(runtime.getStatus()).toBe('idle');
    expect(runtime.pendingCount).toBe(0);
    expect(timelineEmitterEmitMock).not.toHaveBeenCalledWith(
      'deck_kill_detach_fail',
      'transport.queue.reset',
      expect.anything(),
      expect.anything(),
    );
    const persisted = getTransportQueueStore().readSnapshotSafely('deck_kill_detach_fail', 'verify_preserved').pendingMessageEntries;
    expect(persisted.map((e) => e.clientMessageId)).toContain('msg-b');
  });
});
