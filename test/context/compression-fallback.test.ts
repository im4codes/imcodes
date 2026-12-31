import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextModelConfig } from '../../shared/context-types.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE, OPENCODE_SDK_AGENT_TYPE } from '../../shared/agent-types.js';
import {
  DEFAULT_OPENCODE_CONTEXT_MODEL,
  LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS,
  SHARED_CONTEXT_RUNTIME_BACKENDS,
  adaptSharedContextRuntimeConfigForSupportedBackends,
  buildAutoFallbackCompressionTiers,
  defaultSharedContextRuntimeConfig,
  isStrictServerProxyOnlyContextConfig,
  mapAgentTypeToSharedContextRuntimeSelection,
  normalizeSharedContextRuntimeConfig,
  resolveEffectiveSharedContextRuntimeConfig,
} from '../../shared/shared-context-runtime-config.js';
import type { AgentMessage } from '../../shared/agent-message.js';
import type { ProviderError, ProviderModelList, TransportProvider } from '../../src/agent/transport-provider.js';
import {
  OPENCODE_EXCLUDED_FREE_MODELS,
  selectOpenCodeFreeModel,
} from '../../src/agent/opencode-free-model.js';
import { selectOpenCodeFreeModel as reexportedSelectOpenCodeFreeModel } from '../../src/daemon/welcome-session-bootstrap.js';

const {
  listConnectedProviderIdsMock,
  ensureProviderConnectedMock,
  evaluatePolicyMock,
  isEmbeddedSupportedMock,
  resolveCliAsyncMock,
} = vi.hoisted(() => ({
  listConnectedProviderIdsMock: vi.fn<() => string[]>(() => []),
  ensureProviderConnectedMock: vi.fn(),
  evaluatePolicyMock: vi.fn(() => ({ kind: 'cli_search' as const, cliForced: false })),
  isEmbeddedSupportedMock: vi.fn(() => false),
  resolveCliAsyncMock: vi.fn<() => Promise<string | null>>(async () => '/usr/local/bin/opencode'),
}));

vi.mock('../../src/agent/provider-registry.js', () => ({
  listConnectedProviderIds: () => listConnectedProviderIdsMock(),
  ensureProviderConnected: (...args: unknown[]) => ensureProviderConnectedMock(...args),
  getProvider: vi.fn(() => undefined),
  disconnectOwnedProbeProvider: vi.fn(async () => {}),
  isCurrentProvider: vi.fn(() => false),
  getAllProviders: vi.fn(() => []),
}));

vi.mock('../../src/agent/providers/opencode-cli.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/agent/providers/opencode-cli.js')>('../../src/agent/providers/opencode-cli.js');
  return {
    ...actual,
    evaluateOpenCodeTransportPolicy: (...args: unknown[]) => evaluatePolicyMock(...(args as [])),
    isEmbeddedOpenCodeRuntimeSupported: (...args: unknown[]) => isEmbeddedSupportedMock(...(args as [])),
    resolveOpenCodeCliAsyncForSdk: (...args: unknown[]) => resolveCliAsyncMock(...(args as [])),
  };
});

import {
  DEFAULT_COMPRESSION_FALLBACK_TTL_MS,
  __resetCompressionFallbackCacheForTests,
  detectInstalledCompressionFallbackBackends,
  resolveDaemonCompressionUsageContext,
} from '../../src/context/compression-fallback.js';
import {
  __testing__ as compressorTesting,
  compressWithSdk,
  getCircuitBreakerStats,
  resetActiveCompressionRunsForTests,
  resetFailureTracking,
  resumeAcceptingCompression,
  shutdownCompressionProvider,
} from '../../src/context/summary-compressor.js';
import { MaterializationCoordinator } from '../../src/context/materialization-coordinator.js';
import { resetContextStoreClientForTests } from '../../src/store/context-store-worker-client.js';
import { cleanupIsolatedSharedContextDb, createIsolatedSharedContextDb } from '../util/shared-context-db.js';

function createFakeOpenCodeProvider(replyText = '## Problem\nFallback compressed.\n## Done\n- Used OpenCode.') {
  const completeListeners = new Set<(sid: string, msg: AgentMessage) => void>();
  const errorListeners = new Set<(sid: string, err: ProviderError) => void>();
  let seq = 0;

  const provider = {
    id: OPENCODE_SDK_AGENT_TYPE,
    capabilities: { sessionSystemPrompt: true },
    createSession: vi.fn(async () => {
      seq += 1;
      return `oc-sid-${seq}`;
    }),
    send: vi.fn(async (sid: string) => {
      queueMicrotask(() => {
        for (const cb of completeListeners) {
          cb(sid, { content: replyText } as AgentMessage);
        }
      });
    }),
    endSession: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    onComplete(cb: (sid: string, msg: AgentMessage) => void) {
      completeListeners.add(cb);
      return () => { completeListeners.delete(cb); };
    },
    onError(cb: (sid: string, err: ProviderError) => void) {
      errorListeners.add(cb);
      return () => { errorListeners.delete(cb); };
    },
  } as unknown as TransportProvider;

  return { provider, completeListeners, errorListeners };
}

describe('compression-fallback & OpenCode auto fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    __resetCompressionFallbackCacheForTests();
    resetActiveCompressionRunsForTests();
    resumeAcceptingCompression();
    resetFailureTracking();
    listConnectedProviderIdsMock.mockReturnValue([]);
    evaluatePolicyMock.mockReturnValue({ kind: 'cli_search', cliForced: false });
    isEmbeddedSupportedMock.mockReturnValue(false);
    resolveCliAsyncMock.mockResolvedValue('/usr/local/bin/opencode');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    __resetCompressionFallbackCacheForTests();
    await shutdownCompressionProvider();
    resetActiveCompressionRunsForTests();
    resetFailureTracking();
  });

  describe('shared runtime config & strict server-proxy privacy', () => {
    it('maps CLAUDE_CODE_CLI_SDK_AGENT_TYPE to claude-code-sdk / haiku', () => {
      expect(mapAgentTypeToSharedContextRuntimeSelection(CLAUDE_CODE_CLI_SDK_AGENT_TYPE)).toEqual({
        backend: 'claude-code-sdk',
        model: 'haiku',
      });
    });

    it('keeps fallbackBackends strictly at the end of auto fallback tiers without displacing auto primary/backup', () => {
      const baseAuto = defaultSharedContextRuntimeConfig();
      const effective = resolveEffectiveSharedContextRuntimeConfig(baseAuto, {
        sessionAgentType: 'shell',
        activeSessionAgentTypes: [],
        availableBackends: [],
        fallbackBackends: [OPENCODE_SDK_AGENT_TYPE],
      });
      expect(effective.primaryContextBackend).toBe('codex-sdk');
      expect(effective.primaryContextModel).toBe('gpt-6-luna');
      expect(effective.backupContextBackend).toBeUndefined();

      expect(buildAutoFallbackCompressionTiers({
        sessionAgentType: 'shell',
        fallbackBackends: [OPENCODE_SDK_AGENT_TYPE, OPENCODE_SDK_AGENT_TYPE],
      })).toEqual([
        { backend: OPENCODE_SDK_AGENT_TYPE, model: DEFAULT_OPENCODE_CONTEXT_MODEL, preset: undefined, usedBackup: true },
      ]);

      // When opencode-sdk is already active/available, it appears once in its natural position.
      expect(buildAutoFallbackCompressionTiers({
        sessionAgentType: 'agy-sdk',
        availableBackends: [OPENCODE_SDK_AGENT_TYPE, 'codex-sdk'],
        fallbackBackends: [OPENCODE_SDK_AGENT_TYPE],
      })).toEqual([
        { backend: 'codex-sdk', model: 'gpt-6-luna', preset: undefined, usedBackup: true },
        { backend: 'agy-sdk', model: 'gemini-4-hydrogen-low', preset: undefined, usedBackup: true },
        { backend: OPENCODE_SDK_AGENT_TYPE, model: DEFAULT_OPENCODE_CONTEXT_MODEL, preset: undefined, usedBackup: true },
      ]);
    });

    it('does not auto-fill codex-sdk backup for manual server-proxy without backup across normalize and capability adaptation', () => {
      const normalized = normalizeSharedContextRuntimeConfig({
        modelSelectionMode: 'manual',
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
      });
      expect(normalized.backupContextBackend).toBeUndefined();
      expect(normalized.backupContextModel).toBeUndefined();
      expect(isStrictServerProxyOnlyContextConfig(normalized)).toBe(true);

      // Legacy implicit-manual payload (no modelSelectionMode) also stays strict.
      const implicitManual = normalizeSharedContextRuntimeConfig({
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
      });
      expect(implicitManual.modelSelectionMode).toBe('manual');
      expect(implicitManual.backupContextBackend).toBeUndefined();
      expect(isStrictServerProxyOnlyContextConfig(implicitManual)).toBe(true);

      // Modern daemon advertising server-proxy preserves unset backup (never injects codex-sdk).
      expect(adaptSharedContextRuntimeConfigForSupportedBackends(normalized, SHARED_CONTEXT_RUNTIME_BACKENDS)).toEqual(normalized);
      expect(adaptSharedContextRuntimeConfigForSupportedBackends(normalized, ['server-proxy'])).toEqual(normalized);

      // Legacy daemon lacking server-proxy still downgrades safely.
      expect(
        adaptSharedContextRuntimeConfigForSupportedBackends(normalized, LEGACY_SHARED_CONTEXT_RUNTIME_BACKENDS),
      ).toMatchObject({
        primaryContextBackend: 'codex-sdk',
        backupContextBackend: 'codex-sdk',
      });

      // Explicit third-party backup or backup=server-proxy behaves as specified.
      expect(isStrictServerProxyOnlyContextConfig(normalizeSharedContextRuntimeConfig({
        modelSelectionMode: 'manual',
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
        backupContextBackend: 'server-proxy',
        backupContextModel: 'default',
      }))).toBe(true);
      expect(isStrictServerProxyOnlyContextConfig(normalizeSharedContextRuntimeConfig({
        modelSelectionMode: 'manual',
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
        backupContextBackend: 'claude-code-sdk',
        backupContextModel: 'haiku',
      }))).toBe(false);
    });

    it('preserves two explicit custom OpenCode models without appending auto big-pickle, and skips all autoFallbackTiers in strict server-proxy mode', () => {
      const customOpenCode = normalizeSharedContextRuntimeConfig({
        modelSelectionMode: 'manual',
        primaryContextBackend: OPENCODE_SDK_AGENT_TYPE,
        primaryContextModel: 'custom/opencode-fast',
        backupContextBackend: OPENCODE_SDK_AGENT_TYPE,
        backupContextModel: 'custom/opencode-alt',
      });
      const tiers = compressorTesting.buildCompressionExecutionTiers(customOpenCode, [
        { backend: OPENCODE_SDK_AGENT_TYPE, model: DEFAULT_OPENCODE_CONTEXT_MODEL, usedBackup: true },
        { backend: 'codex-sdk', model: 'gpt-6-luna', usedBackup: true },
      ]);
      expect(tiers).toEqual([
        { backend: OPENCODE_SDK_AGENT_TYPE, model: 'custom/opencode-fast', preset: undefined, usedBackup: false },
        { backend: OPENCODE_SDK_AGENT_TYPE, model: 'custom/opencode-alt', preset: undefined, usedBackup: true },
        { backend: 'codex-sdk', model: 'gpt-6-luna', preset: undefined, usedBackup: true },
      ]);

      const strictProxy = normalizeSharedContextRuntimeConfig({
        modelSelectionMode: 'manual',
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
      });
      expect(compressorTesting.buildCompressionExecutionTiers(strictProxy, [
        { backend: OPENCODE_SDK_AGENT_TYPE, model: DEFAULT_OPENCODE_CONTEXT_MODEL, usedBackup: true },
      ])).toEqual([
        { backend: 'server-proxy', model: 'default', preset: undefined, usedBackup: false },
      ]);
    });
  });

  describe('detectInstalledCompressionFallbackBackends', () => {
    it('fast-paths connected opencode-sdk with zero disk/policy checks', async () => {
      listConnectedProviderIdsMock.mockReturnValue([OPENCODE_SDK_AGENT_TYPE]);
      const result = await detectInstalledCompressionFallbackBackends();
      expect(result).toEqual([OPENCODE_SDK_AGENT_TYPE]);
      expect(evaluatePolicyMock).not.toHaveBeenCalled();
      expect(resolveCliAsyncMock).not.toHaveBeenCalled();
    });

    it('respects invalid_config, embedded, cliForced, and cli_search fallback policies', async () => {
      expect(await detectInstalledCompressionFallbackBackends({
        listConnectedProviders: () => [],
        evaluatePolicy: () => ({ kind: 'invalid_config', message: 'bad' }),
        isEmbeddedSupported: () => true,
        resolveCliAsync: async () => '/usr/local/bin/opencode',
      })).toEqual([]);

      expect(await detectInstalledCompressionFallbackBackends({
        listConnectedProviders: () => [],
        evaluatePolicy: () => ({ kind: 'embedded', reason: 'explicit-embedded' }),
        isEmbeddedSupported: () => true,
      })).toEqual([OPENCODE_SDK_AGENT_TYPE]);

      expect(await detectInstalledCompressionFallbackBackends({
        listConnectedProviders: () => [],
        evaluatePolicy: () => ({ kind: 'embedded', reason: 'explicit-embedded' }),
        isEmbeddedSupported: () => false,
      })).toEqual([]);

      // cliForced=true (e.g. IMCODES_OPENCODE_TRANSPORT=v2-cli) without CLI binary must NOT claim embedded.
      expect(await detectInstalledCompressionFallbackBackends({
        listConnectedProviders: () => [],
        evaluatePolicy: () => ({ kind: 'cli_search', cliForced: true, explicitTransport: 'v2-cli' }),
        isEmbeddedSupported: () => true,
        resolveCliAsync: async () => null,
      })).toEqual([]);

      // cliForced=false falls back to embedded when CLI is missing and embedded is supported.
      expect(await detectInstalledCompressionFallbackBackends({
        listConnectedProviders: () => [],
        evaluatePolicy: () => ({ kind: 'cli_search', cliForced: false }),
        isEmbeddedSupported: () => true,
        resolveCliAsync: async () => null,
      })).toEqual([OPENCODE_SDK_AGENT_TYPE]);
    });

    it('caches results with TTL, dedupes concurrent calls, and resets via helper', async () => {
      vi.useFakeTimers();
      let resolveProbe!: (val: string | null) => void;
      resolveCliAsyncMock.mockImplementationOnce(() => new Promise((resolve) => {
        resolveProbe = resolve;
      }));

      const p1 = detectInstalledCompressionFallbackBackends();
      const p2 = detectInstalledCompressionFallbackBackends();
      expect(resolveCliAsyncMock).toHaveBeenCalledTimes(1);
      resolveProbe('/usr/local/bin/opencode');
      expect(await Promise.all([p1, p2])).toEqual([[OPENCODE_SDK_AGENT_TYPE], [OPENCODE_SDK_AGENT_TYPE]]);

      // Cached hit within TTL does not re-probe.
      expect(await detectInstalledCompressionFallbackBackends()).toEqual([OPENCODE_SDK_AGENT_TYPE]);
      expect(resolveCliAsyncMock).toHaveBeenCalledTimes(1);

      // After TTL expires, probes again.
      vi.advanceTimersByTime(DEFAULT_COMPRESSION_FALLBACK_TTL_MS + 1);
      resolveCliAsyncMock.mockResolvedValueOnce(null);
      expect(await detectInstalledCompressionFallbackBackends()).toEqual([]);
      expect(resolveCliAsyncMock).toHaveBeenCalledTimes(2);

      // Explicit test reset forces immediate re-probe.
      __resetCompressionFallbackCacheForTests();
      resolveCliAsyncMock.mockResolvedValueOnce('/usr/local/bin/opencode');
      expect(await detectInstalledCompressionFallbackBackends()).toEqual([OPENCODE_SDK_AGENT_TYPE]);
      expect(resolveCliAsyncMock).toHaveBeenCalledTimes(3);
    });

    it('populates fallbackBackends in resolveDaemonCompressionUsageContext', async () => {
      const usage = await resolveDaemonCompressionUsageContext({
        sessionAgentType: 'claude-code-sdk',
        activeSessionAgentTypes: ['claude-code-sdk'],
        listConnectedProviders: () => ['claude-code-sdk'],
        detectFallbackBackends: async () => [OPENCODE_SDK_AGENT_TYPE],
      });
      expect(usage).toEqual({
        sessionAgentType: 'claude-code-sdk',
        activeSessionAgentTypes: ['claude-code-sdk'],
        availableBackends: ['claude-code-sdk'],
        fallbackBackends: [OPENCODE_SDK_AGENT_TYPE],
      });
    });
  });

  describe('OpenCode free-model selection & error classification', () => {
    it('re-exports selectOpenCodeFreeModel and honors excludedModels case-insensitively', () => {
      expect(reexportedSelectOpenCodeFreeModel).toBe(selectOpenCodeFreeModel);
      const catalog: ProviderModelList = {
        isAuthenticated: true,
        modelCatalogSource: 'live',
        defaultModel: 'opencode/big-pickle',
        models: [
          { id: 'opencode/big-pickle', label: 'Big Pickle' },
          { id: 'opencode/deepseek-r1-free', label: 'DeepSeek Free' },
          { id: 'opencode/beam-free', label: 'Beam Free' },
          { id: 'openai/gpt-5', label: 'Paid GPT' },
        ],
      };
      expect(selectOpenCodeFreeModel(catalog, { excludedModels: new Set(['OPENCODE/BIG-PICKLE']) })).toBe(
        'opencode/deepseek-r1-free',
      );
      expect(
        compressorTesting.selectFallbackCompressionModel(
          OPENCODE_SDK_AGENT_TYPE,
          catalog,
          new Set(['opencode/big-pickle']),
        ),
      ).toBe('opencode/deepseek-r1-free');
    });

    it('filters OPENCODE_EXCLUDED_FREE_MODELS even when falling through to selectLightestCompressionModel', () => {
      const excludedIds = [...OPENCODE_EXCLUDED_FREE_MODELS];
      const catalog: ProviderModelList = {
        isAuthenticated: true,
        modelCatalogSource: 'live',
        models: [
          ...excludedIds.map((id) => ({ id, label: id })),
          { id: 'openai/gpt-5-mini', label: 'Paid Mini' },
        ],
      };
      // All reliable free models are excluded; fallback must never select opencode/beam-free etc.
      const picked = compressorTesting.selectFallbackCompressionModel(
        OPENCODE_SDK_AGENT_TYPE,
        catalog,
        new Set(),
      );
      expect(picked === null || !OPENCODE_EXCLUDED_FREE_MODELS.has(picked)).toBe(true);
      expect(picked).toBe('openai/gpt-5-mini');

      // When only excluded free IDs exist, returns null.
      expect(
        compressorTesting.selectFallbackCompressionModel(
          OPENCODE_SDK_AGENT_TYPE,
          { isAuthenticated: true, modelCatalogSource: 'live', models: excludedIds.map((id) => ({ id, label: id })) },
          new Set(),
        ),
      ).toBeNull();
    });

    it('classifies plain-text account-on-hold messages as permanent auth errors (no transient retry)', () => {
      expect(compressorTesting.classifyCompressionError(new Error('Your account is on hold. Please contact support.'))).toEqual({
        retryable: false,
        code: 'auth',
      });
      expect(compressorTesting.classifyCompressionError(new Error('API error: account on hold'))).toEqual({
        retryable: false,
        code: 'auth',
      });
    });
  });

  describe('end-to-end compression fallback & privacy invariants', () => {
    it('falls back to installed opencode-sdk when primary and backup breakers are open (no connected session)', async () => {
      const fake = createFakeOpenCodeProvider();
      ensureProviderConnectedMock.mockResolvedValue(fake.provider);

      const now = Date.now();
      for (let i = 0; i < 3; i += 1) {
        compressorTesting.recordFailure('codex-sdk', now);
        compressorTesting.recordFailure('claude-code-sdk', now);
      }
      const config = normalizeSharedContextRuntimeConfig({
        modelSelectionMode: 'manual',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'haiku',
        backupContextBackend: 'codex-sdk',
        backupContextModel: 'gpt-6-luna',
      });
      const autoFallbackTiers = buildAutoFallbackCompressionTiers({
        fallbackBackends: [OPENCODE_SDK_AGENT_TYPE],
      });

      const res = await compressWithSdk({
        events: [{
          id: 'e1',
          sessionId: 's1',
          namespace: { scope: 'personal', projectId: 'p1' },
          eventType: 'user.message',
          content: 'Summarize progress',
          createdAt: now,
        } as never],
        modelConfig: config,
        autoFallbackTiers,
      });

      expect(res.fromSdk).toBe(true);
      expect(res.backend).toBe(OPENCODE_SDK_AGENT_TYPE);
      expect(res.model).toBe(DEFAULT_OPENCODE_CONTEXT_MODEL);
      expect(res.usedBackup).toBe(true);
      expect(ensureProviderConnectedMock).toHaveBeenCalledWith(OPENCODE_SDK_AGENT_TYPE, {}, { fallbackOnly: true });
    });

    it('never falls back to opencode-sdk for strict manual server-proxy-only configs', async () => {
      const fetchSpy = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'compression_proxy_unavailable' }), { status: 503 }),
      );
      vi.stubGlobal('fetch', fetchSpy);

      const strictProxy = normalizeSharedContextRuntimeConfig({
        modelSelectionMode: 'manual',
        primaryContextBackend: 'server-proxy',
        primaryContextModel: 'default',
      });
      const autoFallbackTiers = buildAutoFallbackCompressionTiers({
        fallbackBackends: [OPENCODE_SDK_AGENT_TYPE],
      });

      const res = await compressWithSdk({
        events: [{
          id: 'e2',
          sessionId: 's1',
          namespace: { scope: 'personal', projectId: 'p1' },
          eventType: 'user.message',
          content: 'Confidential enterprise prompt',
          createdAt: Date.now(),
        } as never],
        modelConfig: strictProxy,
        autoFallbackTiers,
        serverProxyCredentials: {
          workerUrl: 'https://proxy.example.invalid',
          serverId: 'srv-1',
          token: 'tok',
        },
      });

      expect(res.fromSdk).toBe(false);
      expect(res.backend).toBe('none');
      expect(ensureProviderConnectedMock).not.toHaveBeenCalled();
    });

    it('opens opencode-sdk circuit breaker cleanly after 3 failures without impacting primary recovery', () => {
      const now = 1_000_000;
      for (let i = 0; i < 3; i += 1) {
        compressorTesting.recordFailure(OPENCODE_SDK_AGENT_TYPE, now);
      }
      expect(compressorTesting.canCall(OPENCODE_SDK_AGENT_TYPE, now)).toBe(false);
      expect(getCircuitBreakerStats()[OPENCODE_SDK_AGENT_TYPE]?.state).toBe('open');
      expect(compressorTesting.canCall('codex-sdk', now)).toBe(true);
    });

    it('awaits async resolveUsageContext in MaterializationCoordinator and aborts if cancelled during await', async () => {
      const tempDir = await createIsolatedSharedContextDb('compression-fallback-mc');
      try {
        let cancelled = false;
        const compressor = vi.fn();
        const namespace = { scope: 'personal' as const, projectId: 'p1', userId: 'u1' };
        const target = { namespace, kind: 'session' as const, sessionName: 'deck_a_brain' };
        const coordinator = new MaterializationCoordinator({
          thresholds: { eventCount: 99, idleMs: 50, scheduleMs: 200 },
          compressor: compressor as never,
          modelConfig: defaultSharedContextRuntimeConfig() as ContextModelConfig,
          resolveUsageContext: async () => {
            cancelled = true;
            return { fallbackBackends: [OPENCODE_SDK_AGENT_TYPE] };
          },
        });
        await coordinator.ingestEvent({ target, eventType: 'user.turn', content: 'hello world', createdAt: 100 });
        await coordinator.ingestEvent({ target, eventType: 'assistant.text', content: 'reply', createdAt: 110 });
        await coordinator.materializeTarget(target, 'manual', 200, { isCancelled: () => cancelled });
        expect(compressor).not.toHaveBeenCalled();
      } finally {
        resetContextStoreClientForTests();
        await cleanupIsolatedSharedContextDb(tempDir);
      }
    });
  });
});
