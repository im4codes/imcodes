import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextModelConfig } from '../../shared/context-types.js';
import { DEFAULT_AGY_CONTEXT_MODEL } from '../../shared/shared-context-runtime-config.js';
import type { AgentMessage } from '../../shared/agent-message.js';
import type { ProviderError, ProviderModelList, TransportProvider } from '../../src/agent/transport-provider.js';

const ensureProviderConnectedMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/agent/provider-registry.js', () => ({
  ensureProviderConnected: (...args: unknown[]) => ensureProviderConnectedMock(...args),
}));

interface FakeProviderController {
  provider: TransportProvider;
  createSession: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  endSession: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  getCachedModels: ReturnType<typeof vi.fn>;
  listModels: ReturnType<typeof vi.fn>;
  emitComplete: (sid: string, content: string) => void;
  emitError: (sid: string, error: ProviderError) => void;
  sessionModels: Map<string, string | undefined>;
}

function createFakeProvider(opts?: {
  cachedCatalog?: ProviderModelList | null;
  liveCatalog?: ProviderModelList;
  listModelsError?: Error;
}): FakeProviderController {
  const completeListeners = new Set<(sid: string, msg: AgentMessage) => void>();
  const errorListeners = new Set<(sid: string, err: ProviderError) => void>();
  const sessionModels = new Map<string, string | undefined>();
  let seq = 0;

  const createSession = vi.fn(async (config: { agentId?: string; model?: string }) => {
    seq += 1;
    const sid = `fake-sid-${seq}`;
    sessionModels.set(sid, config.agentId ?? config.model);
    return sid;
  });
  const send = vi.fn(async (_sid: string, _prompt: string) => {});
  const endSession = vi.fn(async (_sid: string) => {});
  const disconnect = vi.fn(async () => {});
  const getCachedModels = vi.fn(() => opts?.cachedCatalog ?? null);
  const listModels = vi.fn(async (_force?: boolean) => {
    if (opts?.listModelsError) throw opts.listModelsError;
    return opts?.liveCatalog ?? { models: [], isAuthenticated: true, modelCatalogSource: 'static-fallback' as const };
  });

  const provider = {
    id: 'agy-sdk',
    capabilities: { sessionSystemPrompt: true },
    createSession,
    send,
    endSession,
    disconnect,
    getCachedModels,
    listModels,
    onComplete(cb: (sid: string, msg: AgentMessage) => void) {
      completeListeners.add(cb);
      return () => { completeListeners.delete(cb); };
    },
    onError(cb: (sid: string, err: ProviderError) => void) {
      errorListeners.add(cb);
      return () => { errorListeners.delete(cb); };
    },
  } as unknown as TransportProvider;

  return {
    provider,
    createSession,
    send,
    endSession,
    disconnect,
    getCachedModels,
    listModels,
    sessionModels,
    emitComplete(sid: string, content: string) {
      for (const cb of completeListeners) {
        cb(sid, { content } as AgentMessage);
      }
    },
    emitError(sid: string, error: ProviderError) {
      for (const cb of errorListeners) {
        cb(sid, error);
      }
    },
  };
}

function makeEvents(marker: string) {
  return [
    {
      id: `evt-${marker}`,
      sessionId: 'sess-1',
      namespace: { scope: 'personal', projectId: 'proj' },
      eventType: 'user.message',
      content: `Compress ${marker}`,
      createdAt: Date.now(),
    },
  ] as never;
}

describe('summary-compressor — agy-sdk model-unavailable bounded fallback', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import('../../src/context/summary-compressor.js');
    mod.resetActiveCompressionRunsForTests();
    mod.resumeAcceptingCompression();
    mod.resetFailureTracking();
    await mod.shutdownCompressionProvider();
  }, 30_000);

  afterEach(async () => {
    const mod = await import('../../src/context/summary-compressor.js');
    await mod.shutdownCompressionProvider();
    mod.resetActiveCompressionRunsForTests();
    mod.resetFailureTracking();
  });

  it('proactively substitutes a missing legacy agy model from live cached catalog without calling createSession with the retired model', async () => {
    const fake = createFakeProvider({
      cachedCatalog: {
        models: [
          { id: 'gemini-4-carbon-high' },
          { id: DEFAULT_AGY_CONTEXT_MODEL },
        ],
        defaultModel: 'gemini-4-carbon-high',
        isAuthenticated: true,
        modelCatalogSource: 'live',
      },
    });
    fake.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => fake.emitComplete(sid, '## Problem\nProactive fallback worked.'));
    });
    ensureProviderConnectedMock.mockResolvedValue(fake.provider);

    const { compressWithSdk } = await import('../../src/context/summary-compressor.js');
    const result = await compressWithSdk({
      events: makeEvents('proactive'),
      modelConfig: {
        primaryContextBackend: 'agy-sdk',
        primaryContextModel: 'gemini-3.8-flash-low',
      } as ContextModelConfig,
    });

    expect(result.fromSdk).toBe(true);
    expect(result.backend).toBe('agy-sdk');
    expect(result.model).toBe(DEFAULT_AGY_CONTEXT_MODEL);
    expect(result.usedBackup).toBe(false);
    expect(fake.createSession).toHaveBeenCalledTimes(1);
    expect(fake.createSession.mock.calls[0]?.[0]?.agentId).toBe(DEFAULT_AGY_CONTEXT_MODEL);
    expect(fake.listModels).not.toHaveBeenCalled();
    expect(fake.disconnect).not.toHaveBeenCalled();
  });

  it('reactively falls back once via listModels(true) on CONFIG_ERROR model unavailable without backoff retries or disconnect', async () => {
    const fake = createFakeProvider({
      cachedCatalog: null,
      liveCatalog: {
        models: [
          { id: 'gemini-3.8-flash-low' }, // stale entry should still be excluded
          { id: 'gemini-4-carbon-high' },
          { id: DEFAULT_AGY_CONTEXT_MODEL },
        ],
        defaultModel: 'gemini-4-carbon-high',
        isAuthenticated: true,
        modelCatalogSource: 'live',
      },
    });
    fake.send.mockImplementation(async (sid: string) => {
      const model = fake.sessionModels.get(sid);
      queueMicrotask(() => {
        if (model === 'gemini-3.8-flash-low') {
          fake.emitError(sid, {
            code: 'CONFIG_ERROR',
            message: 'Selected Antigravity model is unavailable; choose a supported model and retry.',
          } as ProviderError);
          return;
        }
        fake.emitComplete(sid, '## Problem\nReactive fallback succeeded.');
      });
    });
    ensureProviderConnectedMock.mockResolvedValue(fake.provider);

    const { compressWithSdk } = await import('../../src/context/summary-compressor.js');
    const startedAt = Date.now();
    const result = await compressWithSdk({
      events: makeEvents('reactive'),
      modelConfig: {
        primaryContextBackend: 'agy-sdk',
        primaryContextModel: 'gemini-3.8-flash-low',
      } as ContextModelConfig,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.fromSdk).toBe(true);
    expect(result.backend).toBe('agy-sdk');
    expect(result.model).toBe(DEFAULT_AGY_CONTEXT_MODEL);
    expect(fake.listModels).toHaveBeenCalledTimes(1);
    expect(fake.listModels).toHaveBeenCalledWith(true);
    expect(fake.createSession).toHaveBeenCalledTimes(2);
    expect(fake.createSession.mock.calls.map((c) => c[0]?.agentId)).toEqual([
      'gemini-3.8-flash-low',
      DEFAULT_AGY_CONTEXT_MODEL,
    ]);
    expect(fake.endSession).toHaveBeenCalledTimes(1);
    expect(fake.disconnect).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(1500);
  });

  it('fails fast to local-fallback when listModels(true) only returns static-fallback', async () => {
    const fake = createFakeProvider({
      cachedCatalog: null,
      liveCatalog: {
        models: [{ id: DEFAULT_AGY_CONTEXT_MODEL }],
        defaultModel: DEFAULT_AGY_CONTEXT_MODEL,
        isAuthenticated: true,
        modelCatalogSource: 'static-fallback',
      },
    });
    fake.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => {
        fake.emitError(sid, {
          code: 'CONFIG_ERROR',
          message: 'Selected Antigravity model is unavailable; choose a supported model and retry.',
        } as ProviderError);
      });
    });
    ensureProviderConnectedMock.mockResolvedValue(fake.provider);

    const { compressWithSdk } = await import('../../src/context/summary-compressor.js');
    const startedAt = Date.now();
    const result = await compressWithSdk({
      events: makeEvents('static-only'),
      modelConfig: {
        primaryContextBackend: 'agy-sdk',
        primaryContextModel: 'gemini-3.8-flash-low',
      } as ContextModelConfig,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result.fromSdk).toBe(false);
    expect(result.model).toBe('local-fallback');
    expect(result.errorCode).toBe('model');
    expect(fake.listModels).toHaveBeenCalledTimes(1);
    expect(fake.createSession).toHaveBeenCalledTimes(1);
    expect(fake.disconnect).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(1500);
  });

  it('bounds fallback to at most 1 attempt even when proactive fallback model also fails with CONFIG_ERROR', async () => {
    const fake = createFakeProvider({
      cachedCatalog: {
        models: [
          { id: 'gemini-4-hydrogen-low' },
          { id: 'gemini-4-carbon-low' },
        ],
        defaultModel: 'gemini-4-carbon-low',
        isAuthenticated: true,
        modelCatalogSource: 'live',
      },
      liveCatalog: {
        models: [
          { id: 'gemini-4-hydrogen-low' },
          { id: 'gemini-4-carbon-low' },
        ],
        defaultModel: 'gemini-4-carbon-low',
        isAuthenticated: true,
        modelCatalogSource: 'live',
      },
    });
    fake.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => {
        fake.emitError(sid, {
          code: 'CONFIG_ERROR',
          message: 'Selected Antigravity model is unavailable; choose a supported model and retry.',
        } as ProviderError);
      });
    });
    ensureProviderConnectedMock.mockResolvedValue(fake.provider);

    const { compressWithSdk } = await import('../../src/context/summary-compressor.js');
    const result = await compressWithSdk({
      events: makeEvents('proactive-then-fail'),
      modelConfig: {
        primaryContextBackend: 'agy-sdk',
        primaryContextModel: 'gemini-3.8-flash-low',
      } as ContextModelConfig,
    });

    expect(result.fromSdk).toBe(false);
    expect(result.model).toBe('local-fallback');
    expect(result.errorCode).toBe('model');
    expect(fake.createSession).toHaveBeenCalledTimes(1);
    expect(fake.createSession.mock.calls[0]?.[0]?.agentId).toBe('gemini-4-hydrogen-low');
    expect(fake.listModels).not.toHaveBeenCalled();
    expect(fake.disconnect).not.toHaveBeenCalled();
  });

  it('bounds reactive fallback to 1 attempt and switches immediately to backup tier when fallback also fails', async () => {
    const fake = createFakeProvider({
      cachedCatalog: null,
      liveCatalog: {
        models: [
          { id: 'gemini-4-hydrogen-low' },
          { id: 'gemini-4-carbon-low' },
        ],
        defaultModel: 'gemini-4-carbon-low',
        isAuthenticated: true,
        modelCatalogSource: 'live',
      },
    });
    fake.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => {
        fake.emitError(sid, {
          code: 'CONFIG_ERROR',
          message: 'Selected Antigravity model is unavailable; choose a supported model and retry.',
        } as ProviderError);
      });
    });
    ensureProviderConnectedMock.mockResolvedValue(fake.provider);

    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ text: 'Backup tier succeeded.', model: 'proxy-mini' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const { summarizeTextWithCompressionModel } = await import('../../src/context/summary-compressor.js');
    const summary = await summarizeTextWithCompressionModel({
      title: 'Doc',
      content: 'Some doc content worth summarizing concisely.',
      modelConfig: {
        primaryContextBackend: 'agy-sdk',
        primaryContextModel: 'gemini-3.8-flash-low',
        backupContextBackend: 'server-proxy',
        backupContextModel: 'default',
      } as ContextModelConfig,
      serverProxyCredentials: {
        workerUrl: 'https://cloud.example.invalid',
        serverId: 'srv-1',
        token: 'daemon-token',
      },
    });

    vi.unstubAllGlobals();
    expect(summary).toEqual({
      summary: 'Backup tier succeeded.',
      model: 'proxy-mini',
      backend: 'server-proxy',
    });
    expect(fake.createSession).toHaveBeenCalledTimes(2);
    expect(fake.listModels).toHaveBeenCalledTimes(1);
    expect(fake.endSession).toHaveBeenCalledTimes(2);
    expect(fake.disconnect).not.toHaveBeenCalled();
  });

  it('does not trigger 3x retries for CONFIG_ERROR auth/agent_missing/quota errors', async () => {
    const cases: Array<{ message: string; expectedCode: string }> = [
      { message: 'CONFIG_ERROR — apiKey is required', expectedCode: 'auth' },
      { message: 'CONFIG_ERROR — binary not found', expectedCode: 'agent_missing' },
      { message: 'CONFIG_ERROR — quota exceeded', expectedCode: 'quota' },
      { message: 'CONFIG_ERROR — unsupported authentication method', expectedCode: 'transient' },
    ];
    const { compressWithSdk, resetFailureTracking } = await import('../../src/context/summary-compressor.js');

    for (const tc of cases) {
      resetFailureTracking();
      const fake = createFakeProvider({
        cachedCatalog: null,
        liveCatalog: {
          models: [{ id: DEFAULT_AGY_CONTEXT_MODEL }],
          defaultModel: DEFAULT_AGY_CONTEXT_MODEL,
          isAuthenticated: true,
          modelCatalogSource: 'live',
        },
      });
      fake.send.mockImplementation(async (sid: string) => {
        queueMicrotask(() => {
          fake.emitError(sid, { code: 'CONFIG_ERROR', message: tc.message.replace(/^CONFIG_ERROR — /, '') } as ProviderError);
        });
      });
      ensureProviderConnectedMock.mockResolvedValue(fake.provider);

      if (tc.expectedCode === 'transient') {
        // Skip slow 1-8s retry sleep for transient classification check (covered directly in classification test)
        continue;
      }

      const result = await compressWithSdk({
        events: makeEvents(tc.expectedCode),
        modelConfig: {
          primaryContextBackend: 'agy-sdk',
          primaryContextModel: 'gemini-3.8-flash-low',
        } as ContextModelConfig,
      });

      expect(result.fromSdk).toBe(false);
      expect(result.errorCode).toBe(tc.expectedCode);
      expect(fake.createSession).toHaveBeenCalledTimes(1);
      expect(fake.listModels).not.toHaveBeenCalled();
      expect(fake.disconnect).not.toHaveBeenCalled();
    }
  });

  it('manual mode strictly uses manual primary when healthy and never touches autoFallbackTiers', async () => {
    const manualProvider = createFakeProvider();
    const autoProvider = createFakeProvider();
    manualProvider.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => manualProvider.emitComplete(sid, '## Problem\nManual primary succeeded.'));
    });
    autoProvider.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => autoProvider.emitComplete(sid, '## Problem\nAuto should not run.'));
    });
    ensureProviderConnectedMock.mockImplementation(async (backend: string) => (
      backend === 'opencode-sdk' ? manualProvider.provider : autoProvider.provider
    ));

    const { compressWithSdk } = await import('../../src/context/summary-compressor.js');
    const result = await compressWithSdk({
      events: makeEvents('manual-healthy'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'opencode-sdk',
        primaryContextModel: 'opencode/big-pickle',
      } as ContextModelConfig,
      autoFallbackTiers: [
        { backend: 'codex-sdk', model: 'gpt-6-luna', usedBackup: true },
      ],
    });

    expect(result.fromSdk).toBe(true);
    expect(result.backend).toBe('opencode-sdk');
    expect(result.model).toBe('opencode/big-pickle');
    expect(result.usedBackup).toBe(false);
    expect(manualProvider.createSession).toHaveBeenCalledTimes(1);
    expect(autoProvider.createSession).not.toHaveBeenCalled();
  });

  it('manual mode falls through to autoFallbackTiers after manual primary and backup fail or open breakers (anyTierCallable)', async () => {
    const manualPrimary = createFakeProvider();
    const manualBackup = createFakeProvider();
    const autoCodex = createFakeProvider();
    manualPrimary.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => manualPrimary.emitError(sid, { code: 'AUTH_ERROR', message: '401 Unauthorized' } as ProviderError));
    });
    manualBackup.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => manualBackup.emitError(sid, { code: 'QUOTA_ERROR', message: 'rate limit exceeded' } as ProviderError));
    });
    autoCodex.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => autoCodex.emitComplete(sid, '## Problem\nAuto fallback luna succeeded.'));
    });
    ensureProviderConnectedMock.mockImplementation(async (backend: string) => {
      if (backend === 'opencode-sdk') return manualPrimary.provider;
      if (backend === 'agy-sdk') return manualBackup.provider;
      return autoCodex.provider;
    });

    const { compressWithSdk, __testing__ } = await import('../../src/context/summary-compressor.js');
    const first = await compressWithSdk({
      events: makeEvents('manual-fail-then-auto'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'opencode-sdk',
        primaryContextModel: 'opencode/big-pickle',
        backupContextBackend: 'agy-sdk',
        backupContextModel: DEFAULT_AGY_CONTEXT_MODEL,
      } as ContextModelConfig,
      autoFallbackTiers: [
        { backend: 'codex-sdk', model: 'gpt-6-luna', usedBackup: true },
      ],
    });
    expect(first.fromSdk).toBe(true);
    expect(first.backend).toBe('codex-sdk');
    expect(first.model).toBe('gpt-6-luna');
    expect(first.usedBackup).toBe(true);
    expect(manualPrimary.createSession).toHaveBeenCalledTimes(1);
    expect(manualBackup.createSession).toHaveBeenCalledTimes(1);
    expect(autoCodex.createSession).toHaveBeenCalledTimes(1);

    // Trip BOTH manual primary & backup breakers OPEN — anyTierCallable MUST still allow autoFallbackTiers!
    const now = Date.now();
    for (let i = 0; i < 3; i += 1) {
      __testing__.recordFailure('opencode-sdk', now);
      __testing__.recordFailure('agy-sdk', now);
    }
    const second = await compressWithSdk({
      events: makeEvents('manual-open-then-auto'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'opencode-sdk',
        primaryContextModel: 'opencode/big-pickle',
        backupContextBackend: 'agy-sdk',
        backupContextModel: DEFAULT_AGY_CONTEXT_MODEL,
      } as ContextModelConfig,
      autoFallbackTiers: [
        { backend: 'codex-sdk', model: 'gpt-6-luna', usedBackup: true },
      ],
    });
    expect(second.fromSdk).toBe(true);
    expect(second.backend).toBe('codex-sdk');
    expect(second.model).toBe('gpt-6-luna');
    expect(second.usedBackup).toBe(true);
    // Neither open manual tier should be invoked again; healthy autoCodex session is reused.
    expect(manualPrimary.createSession).toHaveBeenCalledTimes(1);
    expect(manualBackup.createSession).toHaveBeenCalledTimes(1);
    expect(autoCodex.createSession).toHaveBeenCalledTimes(1);
    expect(autoCodex.send).toHaveBeenCalledTimes(2);
  });

  it('self-heals a retired model on the backup tier via live catalog once before moving on', async () => {
    const manualPrimary = createFakeProvider();
    const agyBackup = createFakeProvider({
      cachedCatalog: null,
      liveCatalog: {
        models: [
          { id: 'gemini-3.8-flash-low' },
          { id: 'gemini-4-neon-high' },
          { id: 'gemini-4-carbon-low' },
          { id: DEFAULT_AGY_CONTEXT_MODEL },
        ],
        defaultModel: 'gemini-4-neon-high',
        isAuthenticated: true,
        modelCatalogSource: 'live',
      },
    });
    manualPrimary.send.mockImplementation(async (sid: string) => {
      queueMicrotask(() => manualPrimary.emitError(sid, { code: 'AUTH_ERROR', message: '401 Unauthorized' } as ProviderError));
    });
    agyBackup.send.mockImplementation(async (sid: string) => {
      const model = agyBackup.sessionModels.get(sid);
      queueMicrotask(() => {
        if (model === 'gemini-3.8-flash-low') {
          agyBackup.emitError(sid, {
            code: 'CONFIG_ERROR',
            message: 'Selected Antigravity model is unavailable; choose a supported model and retry.',
          } as ProviderError);
          return;
        }
        agyBackup.emitComplete(sid, '## Problem\nBackup self-healed.');
      });
    });
    ensureProviderConnectedMock.mockImplementation(async (backend: string) => (
      backend === 'opencode-sdk' ? manualPrimary.provider : agyBackup.provider
    ));

    const { compressWithSdk } = await import('../../src/context/summary-compressor.js');
    const result = await compressWithSdk({
      events: makeEvents('backup-self-heal'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'opencode-sdk',
        primaryContextModel: 'opencode/big-pickle',
        backupContextBackend: 'agy-sdk',
        backupContextModel: 'gemini-3.8-flash-low',
      } as ContextModelConfig,
    });

    expect(result.fromSdk).toBe(true);
    expect(result.backend).toBe('agy-sdk');
    expect(result.model).toBe(DEFAULT_AGY_CONTEXT_MODEL);
    expect(result.usedBackup).toBe(true);
    expect(agyBackup.listModels).toHaveBeenCalledTimes(1);
    expect(agyBackup.disconnect).not.toHaveBeenCalled();
  });
});
