import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextModelConfig } from '../../shared/context-types.js';
import { DEFAULT_AGY_CONTEXT_MODEL } from '../../shared/shared-context-runtime-config.js';
import type { AgentMessage } from '../../shared/agent-message.js';
import type { ProviderError, ProviderModelList, TransportProvider } from '../../src/agent/transport-provider.js';

const queryMock = vi.hoisted(() => vi.fn());
const ensureProviderConnectedMock = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => queryMock(...args),
}));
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

  it('auditor: proactive substitute failing with timeout or empty response fails immediately without retrying retired model', async () => {
    for (const errMessage of ['temporary network timeout', 'Provider returned empty response']) {
      const fake = createFakeProvider({
        cachedCatalog: {
          models: [{ id: DEFAULT_AGY_CONTEXT_MODEL }],
          defaultModel: DEFAULT_AGY_CONTEXT_MODEL,
          isAuthenticated: true,
          modelCatalogSource: 'live',
        },
      });
      fake.send.mockImplementation(async (sid: string) => {
        queueMicrotask(() => {
          fake.emitError(sid, { code: 'TRANSIENT', message: errMessage } as ProviderError);
        });
      });
      ensureProviderConnectedMock.mockResolvedValue(fake.provider);

      const { compressWithSdk, resetFailureTracking, shutdownCompressionProvider } = await import('../../src/context/summary-compressor.js');
      resetFailureTracking();
      await shutdownCompressionProvider();

      const startedAt = Date.now();
      const result = await compressWithSdk({
        events: makeEvents(`proactive-transient-${errMessage}`),
        modelConfig: {
          primaryContextBackend: 'agy-sdk',
          primaryContextModel: 'gemini-3.8-flash-low',
        } as ContextModelConfig,
      });
      const elapsedMs = Date.now() - startedAt;

      expect(result.fromSdk).toBe(false);
      expect(fake.createSession).toHaveBeenCalledTimes(1);
      expect(fake.createSession.mock.calls.map((c) => c[0]?.agentId)).toEqual([DEFAULT_AGY_CONTEXT_MODEL]);
      expect(fake.listModels).not.toHaveBeenCalled();
      expect(elapsedMs).toBeLessThan(800);
    }
  });

  it('auditor: reactive substitute failing with timeout or empty response fails immediately without 3x retries', async () => {
    for (const errMessage of ['temporary network timeout', 'Provider returned empty response']) {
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
        const model = fake.sessionModels.get(sid);
        queueMicrotask(() => {
          if (model === 'gemini-3.8-flash-low') {
            fake.emitError(sid, {
              code: 'CONFIG_ERROR',
              message: 'Selected Antigravity model is unavailable; choose a supported model and retry.',
            } as ProviderError);
            return;
          }
          fake.emitError(sid, { code: 'TRANSIENT', message: errMessage } as ProviderError);
        });
      });
      ensureProviderConnectedMock.mockResolvedValue(fake.provider);

      const { compressWithSdk, resetFailureTracking, shutdownCompressionProvider } = await import('../../src/context/summary-compressor.js');
      resetFailureTracking();
      await shutdownCompressionProvider();

      const startedAt = Date.now();
      const result = await compressWithSdk({
        events: makeEvents(`reactive-transient-${errMessage}`),
        modelConfig: {
          primaryContextBackend: 'agy-sdk',
          primaryContextModel: 'gemini-3.8-flash-low',
        } as ContextModelConfig,
      });
      const elapsedMs = Date.now() - startedAt;

      expect(result.fromSdk).toBe(false);
      expect(fake.createSession.mock.calls.map((c) => c[0]?.agentId)).toEqual([
        'gemini-3.8-flash-low',
        DEFAULT_AGY_CONTEXT_MODEL,
      ]);
      expect(fake.listModels).toHaveBeenCalledTimes(1);
      expect(elapsedMs).toBeLessThan(800);
    }
  });

  it('auditor: does not swap models for Authentication method not supported, AGY auth required, or AGY CLI missing; accepts structured errors', async () => {
    const nonModelCases: Array<{ err: unknown; expectedCode: string }> = [
      { err: new Error('Provider error: CONFIG_ERROR — Authentication method not supported'), expectedCode: 'auth' },
      { err: { code: 'AUTH_FAILED', message: 'Antigravity authentication is required. Complete the official CLI login and retry.' }, expectedCode: 'auth' },
      { err: new Error('The Antigravity CLI (`agy`) was not found. Install it, or set AGY_CLI_PATH.'), expectedCode: 'agent_missing' },
    ];
    const { compressWithSdk, resetFailureTracking, shutdownCompressionProvider } = await import('../../src/context/summary-compressor.js');

    for (const tc of nonModelCases) {
      resetFailureTracking();
      await shutdownCompressionProvider();
      const fake = createFakeProvider({
        cachedCatalog: null,
        liveCatalog: {
          models: [{ id: DEFAULT_AGY_CONTEXT_MODEL }],
          defaultModel: DEFAULT_AGY_CONTEXT_MODEL,
          isAuthenticated: true,
          modelCatalogSource: 'live',
        },
      });
      fake.send.mockRejectedValueOnce(tc.err);
      ensureProviderConnectedMock.mockResolvedValue(fake.provider);

      const res = await compressWithSdk({
        events: makeEvents(`non-model-${tc.expectedCode}`),
        modelConfig: {
          primaryContextBackend: 'agy-sdk',
          primaryContextModel: 'gemini-3.8-flash-low',
        } as ContextModelConfig,
      });

      expect(res.fromSdk).toBe(false);
      expect(res.errorCode).toBe(tc.expectedCode);
      expect(fake.createSession).toHaveBeenCalledTimes(1);
      expect(fake.listModels).not.toHaveBeenCalled();
    }

    // Structured model-unavailable error object MUST still trigger single live fallback.
    resetFailureTracking();
    await shutdownCompressionProvider();
    const fakeModel = createFakeProvider({
      cachedCatalog: null,
      liveCatalog: {
        models: [{ id: DEFAULT_AGY_CONTEXT_MODEL }],
        defaultModel: DEFAULT_AGY_CONTEXT_MODEL,
        isAuthenticated: true,
        modelCatalogSource: 'live',
      },
    });
    fakeModel.send.mockImplementation(async (sid: string) => {
      if (fakeModel.sessionModels.get(sid) === 'gemini-3.8-flash-low') {
        throw { code: 'CONFIG_ERROR', message: 'Selected Antigravity model is unavailable' };
      }
      queueMicrotask(() => fakeModel.emitComplete(sid, '## Problem\nStructured fallback OK.'));
    });
    ensureProviderConnectedMock.mockResolvedValue(fakeModel.provider);

    const recovered = await compressWithSdk({
      events: makeEvents('structured-model-err'),
      modelConfig: {
        primaryContextBackend: 'agy-sdk',
        primaryContextModel: 'gemini-3.8-flash-low',
      } as ContextModelConfig,
    });
    expect(recovered.fromSdk).toBe(true);
    expect(recovered.model).toBe(DEFAULT_AGY_CONTEXT_MODEL);
    expect(fakeModel.listModels).toHaveBeenCalledTimes(1);
  });

  it('auditor: non-preset claude-code-sdk self-heals once from stream.supportedModels() and fails fast without live catalog', async () => {
    const { compressWithSdk, resetFailureTracking } = await import('../../src/context/summary-compressor.js');

    // Case 1: stream.supportedModels() returns live catalog -> swaps once to claude-haiku-4-5 and succeeds.
    resetFailureTracking();
    queryMock.mockReset();
    let callIdx = 0;
    queryMock.mockImplementation((arg: { options?: { model?: string } }) => {
      callIdx += 1;
      const isFirst = callIdx === 1;
      expect(arg.options?.model).toBe(isFirst ? 'claude-retired-1' : 'claude-haiku-4-5');
      const gen = (async function* () {
        if (isFirst) {
          throw new Error("model not found: 'claude-retired-1'");
        }
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: '## Problem\nClaude self-healed.' }] },
        };
      })() as AsyncGenerator<unknown> & { close: () => void; supportedModels: () => Promise<Array<{ value: string }>> };
      gen.close = vi.fn();
      gen.supportedModels = vi.fn().mockResolvedValue([
        { value: 'claude-opus-4-7' },
        { value: 'claude-haiku-4-5' },
      ]);
      return gen;
    });

    const healed = await compressWithSdk({
      events: makeEvents('claude-self-heal'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'claude-retired-1',
      } as ContextModelConfig,
    });
    expect(healed.fromSdk).toBe(true);
    expect(healed.backend).toBe('claude-code-sdk');
    expect(healed.model).toBe('claude-haiku-4-5');
    expect(queryMock).toHaveBeenCalledTimes(2);
    expect(ensureProviderConnectedMock).not.toHaveBeenCalled();

    // Case 2: no supportedModels() -> fails fast with 1 attempt, never consults static provider listModels().
    resetFailureTracking();
    queryMock.mockReset();
    queryMock.mockImplementation(() => {
      const gen = (async function* () {
        throw new Error("model not found: 'claude-retired-1'");
      })() as AsyncGenerator<unknown> & { close: () => void };
      gen.close = vi.fn();
      return gen;
    });
    const failed = await compressWithSdk({
      events: makeEvents('claude-no-live'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'claude-retired-1',
      } as ContextModelConfig,
    });
    expect(failed.fromSdk).toBe(false);
    expect(failed.errorCode).toBe('model');
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(ensureProviderConnectedMock).not.toHaveBeenCalled();
  });

  it('auditor: handles Claude stream-yielded assistant.error and result.is_error without returning diagnostic text as summary', async () => {
    const { compressWithSdk, resetFailureTracking } = await import('../../src/context/summary-compressor.js');

    // 1. assistant.error = 'model_not_found' + result.is_error = true -> swaps once via supportedModels() and succeeds
    resetFailureTracking();
    queryMock.mockReset();
    let call1 = 0;
    queryMock.mockImplementation((arg: { options?: { model?: string } }) => {
      call1 += 1;
      const isFirst = call1 === 1;
      expect(arg.options?.model).toBe(isFirst ? 'claude-retired-1' : 'claude-haiku-4-5');
      const gen = (async function* () {
        if (isFirst) {
          yield {
            type: 'assistant',
            error: 'model_not_found',
            message: { content: [{ type: 'text', text: 'There is an issue with the selected model.' }] },
          };
          yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [] };
          return;
        }
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: '## Problem\nNormal summary mentioning model_not_found.' }] },
        };
        yield { type: 'result', subtype: 'success', is_error: false };
      })() as AsyncGenerator<unknown> & { close: () => void; supportedModels: () => Promise<Array<{ value: string }>> };
      gen.close = vi.fn();
      gen.supportedModels = vi.fn().mockResolvedValue([
        { value: 'claude-opus-4-7' },
        { value: 'claude-haiku-4-5' },
      ]);
      return gen;
    });

    const recoveredFromAssistantErr = await compressWithSdk({
      events: makeEvents('claude-stream-model-not-found'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'claude-retired-1',
      } as ContextModelConfig,
    });
    expect(recoveredFromAssistantErr.fromSdk).toBe(true);
    expect(recoveredFromAssistantErr.model).toBe('claude-haiku-4-5');
    expect(recoveredFromAssistantErr.summary).toContain('Normal summary mentioning model_not_found');
    expect(queryMock).toHaveBeenCalledTimes(2);

    // 2. assistant.error = 'authentication_failed' + result.is_error = true -> auth error, 1 attempt, no supportedModels()
    resetFailureTracking();
    queryMock.mockReset();
    const authSupportedModels = vi.fn();
    queryMock.mockImplementation(() => {
      const gen = (async function* () {
        yield {
          type: 'assistant',
          error: 'authentication_failed',
          message: { content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] },
        };
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: [] };
      })() as AsyncGenerator<unknown> & { close: () => void; supportedModels: () => Promise<Array<{ value: string }>> };
      gen.close = vi.fn();
      gen.supportedModels = authSupportedModels;
      return gen;
    });

    const authFail = await compressWithSdk({
      events: makeEvents('claude-stream-auth-failed'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'claude-retired-1',
      } as ContextModelConfig,
    });
    expect(authFail.fromSdk).toBe(false);
    expect(authFail.errorCode).toBe('auth');
    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(authSupportedModels).not.toHaveBeenCalled();

    // 3. result.is_error = true with errors: ['model not found: claude-retired-1'] only -> single fallback, not 3x empty_response
    resetFailureTracking();
    queryMock.mockReset();
    let call3 = 0;
    queryMock.mockImplementation((arg: { options?: { model?: string } }) => {
      call3 += 1;
      const isFirst = call3 === 1;
      expect(arg.options?.model).toBe(isFirst ? 'claude-retired-1' : 'claude-haiku-4-5');
      const gen = (async function* () {
        if (isFirst) {
          yield {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ['model not found: claude-retired-1'],
          };
          return;
        }
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: '## Problem\nRecovered from result error.' }] },
        };
        yield { type: 'result', subtype: 'success', is_error: false };
      })() as AsyncGenerator<unknown> & { close: () => void; supportedModels: () => Promise<Array<{ value: string }>> };
      gen.close = vi.fn();
      gen.supportedModels = vi.fn().mockResolvedValue([
        { value: 'claude-opus-4-7' },
        { value: 'claude-haiku-4-5' },
      ]);
      return gen;
    });

    const recoveredFromResultErr = await compressWithSdk({
      events: makeEvents('claude-result-is-error'),
      modelConfig: {
        modelSelectionMode: 'manual',
        primaryContextBackend: 'claude-code-sdk',
        primaryContextModel: 'claude-retired-1',
      } as ContextModelConfig,
    });
    expect(recoveredFromResultErr.fromSdk).toBe(true);
    expect(recoveredFromResultErr.model).toBe('claude-haiku-4-5');
    expect(queryMock).toHaveBeenCalledTimes(2);
  });

  it('auditor: dotted model ID CONFIG_ERROR (gemini-3.8-flash-low, gpt-5.4-mini) triggers single live fallback', async () => {
    const { compressWithSdk, resetFailureTracking, shutdownCompressionProvider } = await import('../../src/context/summary-compressor.js');

    for (const badModel of ['gemini-3.8-flash-low', 'gpt-5.4-mini']) {
      resetFailureTracking();
      await shutdownCompressionProvider();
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
        if (fake.sessionModels.get(sid) === badModel) {
          throw { code: 'CONFIG_ERROR', message: `Model ${badModel} is unavailable` };
        }
        queueMicrotask(() => fake.emitComplete(sid, '## Problem\nDotted ID recovered.'));
      });
      ensureProviderConnectedMock.mockResolvedValue(fake.provider);

      const res = await compressWithSdk({
        events: makeEvents(`dotted-${badModel}`),
        modelConfig: {
          primaryContextBackend: 'agy-sdk',
          primaryContextModel: badModel,
        } as ContextModelConfig,
      });
      expect(res.fromSdk).toBe(true);
      expect(res.model).toBe(DEFAULT_AGY_CONTEXT_MODEL);
      expect(fake.listModels).toHaveBeenCalledTimes(1);
    }
  });
});
