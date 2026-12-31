import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '../../shared/agent-message.js';
import type { ContextNamespace, ContextTargetRef } from '../../shared/context-types.js';
import { OPENCODE_SDK_AGENT_TYPE } from '../../shared/agent-types.js';
import { DEFAULT_OPENCODE_CONTEXT_MODEL } from '../../shared/shared-context-runtime-config.js';
import type { ProviderError, TransportProvider } from '../../src/agent/transport-provider.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';

const {
  codexBehavior,
  opencodeBehavior,
  resolveCliAsyncMock,
  isEmbeddedSupportedMock,
  evaluatePolicyMock,
} = vi.hoisted(() => ({
  codexBehavior: {
    shouldFailConnect: false,
    replyText: '## Problem\nCodex recovered.\n## Done\n- Back on primary.',
    connectCalls: 0,
    sendCalls: 0,
  },
  opencodeBehavior: {
    shouldFailSend: false,
    replyText: '## Problem\nOpenCode fallback.\n## Done\n- Handled fallback.',
    connectCalls: 0,
    sendCalls: 0,
  },
  resolveCliAsyncMock: vi.fn<() => Promise<string | null>>(async () => '/usr/local/bin/opencode'),
  isEmbeddedSupportedMock: vi.fn(() => false),
  evaluatePolicyMock: vi.fn(() => ({ kind: 'cli_search' as const, cliForced: false })),
}));

function makeFakeProviderClass(id: string, behavior: {
  shouldFailConnect?: boolean;
  shouldFailSend?: boolean;
  replyText: string;
  connectCalls: number;
  sendCalls: number;
}) {
  return class FakeProvider {
    id = id;
    capabilities = { sessionSystemPrompt: true };
    private completeListeners = new Set<(sid: string, msg: AgentMessage) => void>();
    private errorListeners = new Set<(sid: string, err: ProviderError) => void>();
    private seq = 0;

    async connect(): Promise<void> {
      behavior.connectCalls += 1;
      if (behavior.shouldFailConnect) {
        throw Object.assign(new Error(`${id} binary not found`), { code: 'PROVIDER_NOT_FOUND' });
      }
    }

    async disconnect(): Promise<void> {}

    async createSession(): Promise<string> {
      this.seq += 1;
      return `${id}-sid-${this.seq}`;
    }

    async endSession(): Promise<void> {}

    async send(sid: string): Promise<void> {
      behavior.sendCalls += 1;
      queueMicrotask(() => {
        if (behavior.shouldFailSend) {
          for (const cb of this.errorListeners) {
            cb(sid, { message: `${id} unauthorized`, code: 'AUTH_FAILED', retryable: false } as ProviderError);
          }
          return;
        }
        for (const cb of this.completeListeners) {
          cb(sid, { content: behavior.replyText } as AgentMessage);
        }
      });
    }

    onComplete(cb: (sid: string, msg: AgentMessage) => void) {
      this.completeListeners.add(cb);
      return () => { this.completeListeners.delete(cb); };
    }

    onError(cb: (sid: string, err: ProviderError) => void) {
      this.errorListeners.add(cb);
      return () => { this.errorListeners.delete(cb); };
    }

    onDelta() { return () => {}; }
    onStatus() { return () => {}; }
  };
}

vi.mock('../../src/agent/providers/codex-sdk.js', () => ({
  CodexSdkProvider: makeFakeProviderClass('codex-sdk', codexBehavior),
}));
vi.mock('../../src/agent/providers/opencode-sdk.js', () => ({
  OpenCodeSdkProvider: makeFakeProviderClass(OPENCODE_SDK_AGENT_TYPE, opencodeBehavior),
}));
vi.mock('../../src/daemon/transport-relay.js', () => ({
  wireProviderToRelay: vi.fn(),
  broadcastProviderStatus: vi.fn(),
}));
vi.mock('../../src/agent/providers/opencode-cli.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/agent/providers/opencode-cli.js')>(
    '../../src/agent/providers/opencode-cli.js',
  );
  return {
    ...actual,
    evaluateOpenCodeTransportPolicy: () => evaluatePolicyMock(),
    isEmbeddedOpenCodeRuntimeSupported: () => isEmbeddedSupportedMock(),
    resolveOpenCodeCliAsyncForSdk: () => resolveCliAsyncMock(),
  };
});

import {
  disconnectAll,
  ensureProviderConnected,
  listConnectedProviderIds,
} from '../../src/agent/provider-registry.js';
import { __resetCompressionFallbackCacheForTests } from '../../src/context/compression-fallback.js';
import { setContextModelRuntimeConfig } from '../../src/context/context-model-config.js';
import { LiveContextIngestion } from '../../src/context/live-context-ingestion.js';
import {
  __testing__ as compressorTesting,
  compressWithSdk,
  getCircuitBreakerStats,
  getCompressionQueueState,
  resetActiveCompressionRunsForTests,
  resetFailureTracking,
  resumeAcceptingCompression,
  shutdownCompressionProvider,
} from '../../src/context/summary-compressor.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';

describe('compression-fallback full-chain integration (LiveContextIngestion -> Coordinator -> registry -> compressWithSdk)', () => {
  let tempDir: string;
  let namespace: ContextNamespace;
  let target: ContextTargetRef;

  beforeEach(async () => {
    vi.clearAllMocks();
    tempDir = await createIsolatedSharedContextDb('compression-fallback-int');
    namespace = { scope: 'personal', projectId: 'proj-int', userId: 'user-1' };
    target = { namespace, kind: 'session', sessionName: 'deck_proj_shell' };
    codexBehavior.shouldFailConnect = false;
    codexBehavior.connectCalls = 0;
    codexBehavior.sendCalls = 0;
    opencodeBehavior.shouldFailSend = false;
    opencodeBehavior.connectCalls = 0;
    opencodeBehavior.sendCalls = 0;
    resolveCliAsyncMock.mockResolvedValue('/usr/local/bin/opencode');
    isEmbeddedSupportedMock.mockReturnValue(false);
    evaluatePolicyMock.mockReturnValue({ kind: 'cli_search', cliForced: false });
    __resetCompressionFallbackCacheForTests();
    setContextModelRuntimeConfig(null);
    resetActiveCompressionRunsForTests();
    resumeAcceptingCompression();
    resetFailureTracking();
    await shutdownCompressionProvider();
    await disconnectAll();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    __resetCompressionFallbackCacheForTests();
    setContextModelRuntimeConfig(null);
    await shutdownCompressionProvider();
    await disconnectAll();
    resetActiveCompressionRunsForTests();
    resetFailureTracking();
    resetContextStoreClientForTests();
    await cleanupIsolatedSharedContextDb(tempDir);
  });

  it('falls back from failing default codex-sdk to opencode-sdk without self-promoting, and recovers to codex-sdk after cooldown', async () => {
    const ingestion = new LiveContextIngestion({
      sessionLookup: (name) => ({
        name,
        projectName: 'proj-int',
        role: 'brain',
        agentType: 'shell',
        projectDir: tempDir,
        state: 'idle',
        createdAt: 1,
        updatedAt: 1,
      } as never),
      sessionLister: () => [],
      resolveBootstrap: async () => ({} as never),
      thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
    });

    // Round 1: codex-sdk connect fails -> falls back through real registry to opencode-sdk (fallbackOnly).
    codexBehavior.shouldFailConnect = true;
    await ingestion.coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'first prompt', createdAt: 100 });
    await ingestion.coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'first answer', createdAt: 110 });
    const round1 = await ingestion.coordinator.materializeTarget(target, 'manual', 200);

    expect(round1.compression?.fromSdk).toBe(true);
    expect(round1.compression?.backend).toBe(OPENCODE_SDK_AGENT_TYPE);
    expect(round1.compression?.model).toBe(DEFAULT_OPENCODE_CONTEXT_MODEL);
    expect(round1.compression?.usedBackup).toBe(true);
    expect(listConnectedProviderIds()).toEqual([OPENCODE_SDK_AGENT_TYPE]);
    expect(listConnectedProviderIds({ excludeFallbackOnly: true })).toEqual([]);
    expect(codexBehavior.connectCalls).toBe(1);
    expect(opencodeBehavior.connectCalls).toBe(1);

    // Trip codex-sdk breaker and advance past cooldown so codex-sdk becomes half_open.
    const pastNow = Date.now() - 10 * 60_000;
    for (let i = 0; i < 3; i += 1) {
      compressorTesting.recordFailure('codex-sdk', pastNow);
    }
    expect(getCircuitBreakerStats()['codex-sdk']?.state).toBe('open');
    expect(compressorTesting.canCall('codex-sdk', Date.now())).toBe(true);
    expect(getCircuitBreakerStats()['codex-sdk']?.state).toBe('half_open');

    // Round 2: codex-sdk recovers. Because fallback-only opencode-sdk was NOT promoted into
    // availableBackends, codex-sdk is still selected as primary and handles round 2 directly.
    codexBehavior.shouldFailConnect = false;
    await ingestion.coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'second prompt', createdAt: 20_500 });
    await ingestion.coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'second answer', createdAt: 20_600 });
    const round2 = await ingestion.coordinator.materializeTarget(target, 'manual', 21_000);

    expect(round2.compression?.fromSdk).toBe(true);
    expect(round2.compression?.backend).toBe('codex-sdk');
    expect(round2.compression?.usedBackup).toBe(false);
    expect(codexBehavior.connectCalls).toBe(2);
    expect(codexBehavior.sendCalls).toBe(1);
    expect(opencodeBehavior.sendCalls).toBe(1);
    ingestion.dispose();
  });

  it('keeps pre-existing and concurrently promoted normal opencode-sdk connections in non-fallback availableBackends', async () => {
    // Pre-existing normal session connection is NOT excluded even after fallback compression reuses it.
    await ensureProviderConnected(OPENCODE_SDK_AGENT_TYPE, {});
    expect(listConnectedProviderIds({ excludeFallbackOnly: true })).toEqual([OPENCODE_SDK_AGENT_TYPE]);
    await ensureProviderConnected(OPENCODE_SDK_AGENT_TYPE, {}, { fallbackOnly: true });
    expect(listConnectedProviderIds({ excludeFallbackOnly: true })).toEqual([OPENCODE_SDK_AGENT_TYPE]);

    // Disconnect and test concurrent fallback + normal connect -> promoted cleanly.
    await disconnectAll();
    const [pFallback, pNormal] = await Promise.all([
      ensureProviderConnected(OPENCODE_SDK_AGENT_TYPE, {}, { fallbackOnly: true }),
      ensureProviderConnected(OPENCODE_SDK_AGENT_TYPE, {}),
    ]);
    expect(pFallback).toBe(pNormal as TransportProvider);
    expect(listConnectedProviderIds({ excludeFallbackOnly: true })).toEqual([OPENCODE_SDK_AGENT_TYPE]);

    // Pure fallback connect followed by later normal connect promotes cleanly.
    await disconnectAll();
    await ensureProviderConnected(OPENCODE_SDK_AGENT_TYPE, {}, { fallbackOnly: true });
    expect(listConnectedProviderIds({ excludeFallbackOnly: true })).toEqual([]);
    await ensureProviderConnected(OPENCODE_SDK_AGENT_TYPE, {});
    expect(listConnectedProviderIds({ excludeFallbackOnly: true })).toEqual([OPENCODE_SDK_AGENT_TYPE]);
  });

  it('opens opencode-sdk breaker after 3 consecutive failures and releases the compression queue cleanly', async () => {
    opencodeBehavior.shouldFailSend = true;
    const now = Date.now();
    for (let i = 0; i < 3; i += 1) {
      compressorTesting.recordFailure('codex-sdk', now);
    }
    const baseInput = {
      events: [{
        id: 'ev-fail',
        sessionId: 's1',
        namespace,
        eventType: 'user.message',
        content: 'compress me',
        createdAt: now,
      } as never],
      modelConfig: {
        modelSelectionMode: 'auto' as const,
        primaryContextBackend: 'codex-sdk' as const,
        primaryContextModel: 'gpt-6-luna',
      },
      autoFallbackTiers: [
        { backend: OPENCODE_SDK_AGENT_TYPE, model: DEFAULT_OPENCODE_CONTEXT_MODEL, usedBackup: true },
      ],
    };

    for (let i = 0; i < 3; i += 1) {
      const res = await compressWithSdk({ ...baseInput, events: [{ ...baseInput.events[0], id: `ev-${i}` } as never] });
      expect(res.fromSdk).toBe(false);
      expect(res.backend).toBe('none');
      expect(getCompressionQueueState().idle).toBe(true);
    }
    expect(getCircuitBreakerStats()[OPENCODE_SDK_AGENT_TYPE]?.state).toBe('open');
    expect(opencodeBehavior.sendCalls).toBe(3);

    // 4th run short-circuits immediately without calling OpenCode again, leaving queue idle.
    const res4 = await compressWithSdk({ ...baseInput, events: [{ ...baseInput.events[0], id: 'ev-4' } as never] });
    expect(res4.fromSdk).toBe(false);
    expect(res4.backend).toBe('none');
    expect(opencodeBehavior.sendCalls).toBe(3);
    expect(getCompressionQueueState().idle).toBe(true);
  });
});
