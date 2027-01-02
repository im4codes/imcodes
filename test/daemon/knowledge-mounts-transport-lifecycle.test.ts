import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage, MessageDelta } from '../../shared/agent-message.js';
import type { ProviderError, ProviderStatusUpdate, ProviderUsageUpdate, ToolCallEvent, TransportProvider } from '../../src/agent/transport-provider.js';
import { TransportSessionRuntime } from '../../src/agent/transport-session-runtime.js';
import { configureSharedContextRuntime } from '../../src/context/shared-context-runtime.js';
import { resetTransportQueueStoreForTests } from '../../src/daemon/transport-queue-store.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { resetAllKnowledgeInjectionStatesForTests } from '../../src/context/knowledge-mounts-injection.js';
import { COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS } from '../../shared/important-memory.js';
import { KNOWLEDGE_MOUNT_L0_MAX_TOKENS } from '../../shared/knowledge-mounts.js';

const mockEmit = vi.hoisted(() => vi.fn());
const mockResolveImportantPrefix = vi.hoisted(() => vi.fn());
const mockResolveKnowledgePrefix = vi.hoisted(() => vi.fn());
const mockReconcileKnowledgeTurn = vi.hoisted(() => vi.fn());
const mockRegisterResumedKnowledge = vi.hoisted(() => vi.fn());
const mockGetImportantSnapshot = vi.hoisted(() => vi.fn());

vi.mock('../../src/daemon/timeline-emitter.js', () => ({ timelineEmitter: { emit: mockEmit } }));
vi.mock('../../src/context/memory-search.js', () => ({
  searchLocalMemory: vi.fn(),
  searchLocalMemorySemantic: vi.fn().mockResolvedValue({ items: [], stats: {} }),
}));
vi.mock('../../src/daemon/important-memory-sync.js', () => ({
  resolveImportantMemoryPrefixForSession: mockResolveImportantPrefix,
  registerResumedImportantMemorySessionForRuntime: vi.fn(),
}));
vi.mock('../../src/daemon/knowledge-mounts-sync.js', () => ({
  resolveKnowledgeDocsPrefixForSession: mockResolveKnowledgePrefix,
  reconcileKnowledgeSessionForTurn: mockReconcileKnowledgeTurn,
  registerResumedKnowledgeSessionForRuntime: mockRegisterResumedKnowledge,
}));
vi.mock('../../src/context/important-memory-injection.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/context/important-memory-injection.js')>(
    '../../src/context/important-memory-injection.js',
  );
  return {
    ...actual,
    getSessionImportantMemorySnapshot: mockGetImportantSnapshot,
  };
});

function makeProvider() {
  let completeCb: ((s: string, m: AgentMessage) => void) | null = null;
  const provider = {
    id: 'test-km-transport',
    connectionMode: 'persistent',
    sessionOwnership: 'provider',
    capabilities: {
      streaming: true,
      toolCalling: false,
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
    createSession: vi.fn().mockResolvedValue('ps_km_1'),
    endSession: vi.fn().mockResolvedValue(undefined),
    onDelta: (_cb: (s: string, d: MessageDelta) => void) => () => undefined,
    onComplete: (cb: (s: string, m: AgentMessage) => void) => {
      completeCb = cb;
      return () => { completeCb = null; };
    },
    onError: (_cb: (s: string, e: ProviderError) => void) => () => undefined,
    onApprovalRequest: () => undefined,
    onStatus: (_cb: (s: string, st: ProviderStatusUpdate) => void) => () => undefined,
    onUsage: (_cb: (s: string, u: ProviderUsageUpdate) => void) => () => undefined,
    onToolCall: (_cb: (s: string, t: ToolCallEvent) => void) => () => undefined,
    respondApproval: vi.fn().mockResolvedValue(undefined),
    completeTurn(text = 'done') {
      completeCb?.('ps_km_1', { id: `m_${Date.now()}_${Math.random()}`, role: 'assistant', text, timestamp: Date.now() } as AgentMessage);
    },
  };
  return provider as unknown as TransportProvider & { completeTurn: (text?: string) => void };
}

const waitUntil = async (fn: () => boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
};

describe('TransportSessionRuntime knowledge mount boundaries & retry budget', () => {
  beforeEach(() => {
    configureSharedContextRuntime({ workerUrl: 'https://im.test', serverId: 'srv_1', token: 'tok_km_test' });
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllKnowledgeInjectionStatesForTests();
    mockEmit.mockReset();
    mockResolveImportantPrefix.mockReset();
    mockResolveKnowledgePrefix.mockReset();
    mockReconcileKnowledgeTurn.mockReset();
    mockRegisterResumedKnowledge.mockReset();
    mockGetImportantSnapshot.mockReset();

    mockResolveImportantPrefix.mockReturnValue({
      prefixText: '<important-memories>\n- rule\n</important-memories>',
      usedTokens: 0,
      budgetTokens: COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS,
    });
    mockGetImportantSnapshot.mockReturnValue(null);
    mockReconcileKnowledgeTurn.mockResolvedValue({
      ok: true,
      sharedSession: false,
      userId: 'u1',
      audienceDigest: 'private:u1',
      orgUnitAncestorIds: [],
      projectKey: 'repo/km',
    });
  });

  afterEach(() => {
    configureSharedContextRuntime(null);
    resetTransportQueueStoreForTests();
    resetContextStoreClientForTests();
    resetAllKnowledgeInjectionStatesForTests();
  });

  it('preserves sent important-memory token usage on L0 retry after initial timeout, handles zero budget, skips ordinary turns, and re-emits on all 4 boundaries', async () => {
    const provider = makeProvider();
    const runtime = new TransportSessionRuntime(provider, 'deck_test_km_lifecycle');
    await runtime.initialize({
      sessionKey: 'deck_test_km_lifecycle',
      sessionName: 'deck_test_km_lifecycle',
      serverId: 'srv_1',
      trustedOwnerId: 'u1',
      projectName: 'repo/km',
      model: 'model-a',
      systemPrompt: 'sys',
      identityPrompt: '',
    } as never);
    const send = provider.send as ReturnType<typeof vi.fn>;

    // Boundary 1: session_start — Important memory leaves 600 tokens (< 2_000) under the combined ceiling.
    // Initial L0 fetch fails (timeout -> ok: false).
    mockResolveImportantPrefix.mockReturnValueOnce({
      prefixText: '<important-memories>\n- big\n</important-memories>',
      usedTokens: COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS - 600,
      budgetTokens: COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS,
    });
    mockResolveKnowledgePrefix.mockResolvedValueOnce({
      prefixText: '',
      usedTokens: 0,
      ok: false,
      audienceDigest: undefined,
    });

    expect(runtime.send('turn 1')).toBe('sent');
    await waitUntil(() => send.mock.calls.length >= 1);
    expect(mockResolveKnowledgePrefix).toHaveBeenCalledTimes(1);
    expect(mockResolveKnowledgePrefix.mock.calls[0]![0].maxTokens).toBe(600);
    provider.completeTurn('ok 1');

    // Retry on turn 2: MUST subtract the important-memory tokens sent on turn 1 (maxTokens === 600, NOT 2_000!).
    mockResolveKnowledgePrefix.mockResolvedValueOnce({
      prefixText: '<knowledge-docs>\n- DocRetry.md\n</knowledge-docs>',
      usedTokens: 40,
      ok: true,
      audienceDigest: 'private:u1',
    });
    expect(runtime.send('turn 2 retry')).toBe('sent');
    await waitUntil(() => send.mock.calls.length >= 2);
    expect(mockResolveKnowledgePrefix).toHaveBeenCalledTimes(2);
    expect(mockResolveKnowledgePrefix.mock.calls[1]![0].maxTokens).toBe(600);
    expect(JSON.stringify(send.mock.calls[1])).toContain('DocRetry.md');
    provider.completeTurn('ok 2');

    // Ordinary turn 3: MUST NOT re-emit `<knowledge-docs>`, only reconcile!
    expect(runtime.send('turn 3 ordinary')).toBe('sent');
    await waitUntil(() => send.mock.calls.length >= 3);
    expect(mockResolveKnowledgePrefix).toHaveBeenCalledTimes(2);
    expect(mockReconcileKnowledgeTurn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(send.mock.calls[2])).not.toContain('DocRetry.md');
    provider.completeTurn('ok 3');

    // Boundary 2: model_switch via initialize re-triggers `<knowledge-docs>` once.
    await runtime.initialize({
      sessionKey: 'deck_test_km_lifecycle',
      sessionName: 'deck_test_km_lifecycle',
      serverId: 'srv_1',
      trustedOwnerId: 'u1',
      projectName: 'repo/km',
      model: 'model-b',
      startupMemoryAlreadyInjected: true,
      systemPrompt: 'sys',
      identityPrompt: '',
    } as never);
    mockResolveImportantPrefix.mockReturnValueOnce({
      prefixText: '',
      usedTokens: 0,
      budgetTokens: COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS,
    });
    mockResolveKnowledgePrefix.mockResolvedValueOnce({
      prefixText: '<knowledge-docs>\n- DocModelSwitch.md\n</knowledge-docs>',
      usedTokens: 30,
      ok: true,
      audienceDigest: 'private:u1',
    });
    expect(runtime.send('turn 4 model switch')).toBe('sent');
    await waitUntil(() => send.mock.calls.length >= 4);
    expect(mockResolveKnowledgePrefix).toHaveBeenCalledTimes(3);
    expect(mockResolveKnowledgePrefix.mock.calls[2]![0].maxTokens).toBe(KNOWLEDGE_MOUNT_L0_MAX_TOKENS);
    provider.completeTurn('ok 4');

    // Boundary 3: compaction re-triggers `<knowledge-docs>` once; test ZERO remaining budget still registers baseline.
    (runtime as unknown as { reinjectAfterCompaction: (reason: 'compaction' | 'session_text') => void }).reinjectAfterCompaction('compaction');
    mockResolveImportantPrefix.mockReturnValueOnce({
      prefixText: '<important-memories>\n- full\n</important-memories>',
      usedTokens: COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS,
      budgetTokens: COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS,
    });
    mockResolveKnowledgePrefix.mockResolvedValueOnce({
      prefixText: '',
      usedTokens: 0,
      ok: true,
      audienceDigest: 'private:u1',
    });
    expect(runtime.send('turn 5 compaction zero budget')).toBe('sent');
    await waitUntil(() => send.mock.calls.length >= 5);
    expect(mockResolveKnowledgePrefix).toHaveBeenCalledTimes(4);
    expect(mockResolveKnowledgePrefix.mock.calls[3]![0].maxTokens).toBe(0);
    provider.completeTurn('ok 5');

    // Following ordinary turn after zero-budget registration MUST NOT retry `<knowledge-docs>`.
    expect(runtime.send('turn 6 ordinary after zero')).toBe('sent');
    await waitUntil(() => send.mock.calls.length >= 6);
    expect(mockResolveKnowledgePrefix).toHaveBeenCalledTimes(4);
    provider.completeTurn('ok 6');

    // Boundary 4: clear via initialize (startupMemoryAlreadyInjected=false) re-triggers `<knowledge-docs>` once.
    await runtime.initialize({
      sessionKey: 'deck_test_km_lifecycle',
      sessionName: 'deck_test_km_lifecycle',
      serverId: 'srv_1',
      trustedOwnerId: 'u1',
      projectName: 'repo/km',
      model: 'model-b',
      startupMemoryAlreadyInjected: false,
      systemPrompt: 'sys',
      identityPrompt: '',
    } as never);
    mockResolveImportantPrefix.mockReturnValueOnce({
      prefixText: '',
      usedTokens: 0,
      budgetTokens: COMBINED_IDENTITY_AND_MEMORY_MAX_TOKENS,
    });
    mockResolveKnowledgePrefix.mockResolvedValueOnce({
      prefixText: '<knowledge-docs>\n- DocClear.md\n</knowledge-docs>',
      usedTokens: 30,
      ok: true,
      audienceDigest: 'private:u1',
    });
    expect(runtime.send('turn 7 clear')).toBe('sent');
    await waitUntil(() => send.mock.calls.length >= 7);
    expect(mockResolveKnowledgePrefix).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(send.mock.calls[6])).toContain('DocClear.md');
  });
});
