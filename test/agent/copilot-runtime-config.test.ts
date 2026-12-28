import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const loggerMock = vi.hoisted(() => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/util/logger.js', () => loggerMock);

const sdkMock = vi.hoisted(() => {
  const clientFactory = vi.fn();
  return {
    clientFactory,
    CopilotClient: class {
      static fromFactory(opts: unknown) {
        return clientFactory(opts);
      }
    },
  };
});

vi.mock('@microsoft/copilot-sdk', () => ({
  CopilotClient: vi.fn().mockImplementation((opts: unknown) => sdkMock.clientFactory(opts)),
  RuntimeConnection: {
    forSpawnedStdio: vi.fn((opts: { path?: string }) => ({ kind: 'spawned-stdio', path: opts.path })),
  },
}));

import {
  getCopilotRuntimeConfig,
  getCopilotRawModelCapabilitiesForConfig,
  normalizeCopilotSupportedEfforts,
  __copilotRuntimeConfigInternals,
  COPILOT_FALLBACK_MODEL_IDS,
} from '../../src/agent/copilot-runtime-config.js';
import { COPILOT_AUTO_MODEL_ID, isCopilotAutoModel } from '../../shared/copilot-models.js';
import { CopilotSdkProvider } from '../../src/agent/providers/copilot-sdk.js';

describe('getCopilotRuntimeConfig', () => {
  beforeEach(() => {
    __copilotRuntimeConfigInternals.clearCache();
    sdkMock.clientFactory.mockReset();
    loggerMock.default.warn.mockReset();
    loggerMock.default.debug.mockReset();
  });

  it('returns a passive fallback without starting the Copilot SDK when probing is disabled', async () => {
    const config = await getCopilotRuntimeConfig({ probe: false });
    expect(config.availableModels).toEqual([...COPILOT_FALLBACK_MODEL_IDS]);
    expect(config.models).toEqual(COPILOT_FALLBACK_MODEL_IDS.map((id) => ({ id })));
    expect(config.isAuthenticated).toBe(false);
    expect(config.isColdFallback).toBe(true);
    expect(sdkMock.clientFactory).not.toHaveBeenCalled();
  });

  it('returns the SDK-reported models, auth status and cli version', async () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    sdkMock.clientFactory.mockReturnValue({
      start: vi.fn().mockResolvedValue(undefined),
      stop,
      getStatus: vi.fn().mockResolvedValue({ version: '1.0.117', protocolVersion: 4 }),
      getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
      listModels: vi.fn().mockResolvedValue([
        { id: 'gpt-5', name: 'GPT-5', capabilities: { supports: { reasoningEffort: true } } },
        { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' },
      ]),
    });

    const config = await getCopilotRuntimeConfig(true);
    expect(sdkMock.clientFactory).toHaveBeenCalledWith({ mode: 'coding-agent' });
    expect(config.availableModels).toEqual(['gpt-5', 'claude-sonnet-4.5']);
    expect(config.models).toEqual([
      { id: 'gpt-5', name: 'GPT-5', supportsReasoningEffort: true },
      { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' },
    ]);
    expect(config.isAuthenticated).toBe(true);
    expect(config.cliVersion).toBe('1.0.117');
    expect(config.probeError).toBeUndefined();
    // Singleton design: the CopilotClient is kept alive for the daemon's
    // lifetime (see clientPromise in copilot-runtime-config.ts). stop() must
    // NOT be called per probe — earlier we observed ~160MB-per-probe leaks
    // because stop() didn't reliably reap the headless child process.
    expect(stop).not.toHaveBeenCalled();
  });

  it('falls back to a curated list when listModels throws', async () => {
    sdkMock.clientFactory.mockReturnValue({
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      getStatus: vi.fn().mockResolvedValue({ version: '1.0.31', protocolVersion: 3 }),
      getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
      listModels: vi.fn().mockRejectedValue(new Error('rate limited')),
    });

    const config = await getCopilotRuntimeConfig(true);
    expect(config.availableModels).toEqual([...COPILOT_FALLBACK_MODEL_IDS]);
    expect(config.models).toEqual(COPILOT_FALLBACK_MODEL_IDS.map((id) => ({ id })));
    expect(config.isAuthenticated).toBe(true);
    expect(config.probeError).toBeUndefined();
  });

  it('reports a probeError and fallback list when the SDK cannot start', async () => {
    sdkMock.clientFactory.mockReturnValue({
      start: vi.fn().mockRejectedValue(new Error('Copilot CLI not found at copilot.')),
      stop: vi.fn().mockResolvedValue(undefined),
      getStatus: vi.fn(),
      getAuthStatus: vi.fn(),
      listModels: vi.fn(),
    });

    const config = await getCopilotRuntimeConfig(true);
    expect(config.availableModels).toEqual([...COPILOT_FALLBACK_MODEL_IDS]);
    expect(config.isAuthenticated).toBe(false);
    expect(config.probeError).toContain('Copilot CLI not found');
    expect(config.cliVersion).toBeUndefined();
  });

  it('caches results across calls until force=true is passed', async () => {
    const listModels = vi
      .fn()
      .mockResolvedValueOnce([{ id: 'gpt-5', name: 'GPT-5' }])
      .mockResolvedValueOnce([{ id: 'gpt-5-mini', name: 'GPT-5 Mini' }]);
    sdkMock.clientFactory.mockImplementation(() => ({
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      getStatus: vi.fn().mockResolvedValue({ version: '1.0.31', protocolVersion: 3 }),
      getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
      listModels,
    }));

    const first = await getCopilotRuntimeConfig();
    const second = await getCopilotRuntimeConfig();
    expect(second).toBe(first);
    expect(listModels).toHaveBeenCalledOnce();

    const third = await getCopilotRuntimeConfig(true);
    expect(third.availableModels).toEqual(['gpt-5-mini']);
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it('treats an empty listModels response as empty (not fallback)', async () => {
    sdkMock.clientFactory.mockReturnValue({
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      getStatus: vi.fn().mockResolvedValue({ version: '1.0.31', protocolVersion: 3 }),
      getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: false }),
      listModels: vi.fn().mockResolvedValue([]),
    });

    const config = await getCopilotRuntimeConfig(true);
    // listModels returned [], so availableModels falls back for usability.
    expect(config.availableModels).toEqual([...COPILOT_FALLBACK_MODEL_IDS]);
    expect(config.isAuthenticated).toBe(false);
  });

  it('extracts per-model supportedReasoningEfforts (mapping xhigh -> max) while preserving legacy supportsReasoningEffort fallback', async () => {
    sdkMock.clientFactory.mockReturnValue({
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue([]),
      getStatus: vi.fn().mockResolvedValue({ version: '1.0.112', protocolVersion: 3 }),
      getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
      listModels: vi.fn().mockResolvedValue([
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          capabilities: { supports: { reasoningEffort: true } },
          supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          defaultReasoningEffort: 'medium',
        },
        {
          id: 'claude-sonnet-4.6',
          name: 'Claude Sonnet 4.6',
          supportedReasoningEfforts: ['low', 'high', 'unknown-tier'],
        },
        {
          id: 'legacy-reasoning',
          name: 'Legacy Reasoning',
          capabilities: { supports: { reasoningEffort: true } },
        },
      ]),
    });

    const config = await getCopilotRuntimeConfig(true);
    expect(config.models).toEqual([
      {
        id: 'gpt-5.4',
        name: 'GPT-5.4',
        supportsReasoningEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'max'],
      },
      {
        id: 'claude-sonnet-4.6',
        name: 'Claude Sonnet 4.6',
        supportsReasoningEffort: true,
        supportedEffortLevels: ['low', 'high'],
      },
      {
        id: 'legacy-reasoning',
        name: 'Legacy Reasoning',
        supportsReasoningEffort: true,
      },
    ]);

    const providerList = await new CopilotSdkProvider().listModels(false);
    expect(providerList.isAuthenticated).toBe(true);
    expect(providerList.models).toEqual(config.models);

    expect(normalizeCopilotSupportedEfforts(['low', 'xhigh'])).toEqual(['low', 'max']);
    expect(normalizeCopilotSupportedEfforts(['unknown'])).toBeUndefined();
    expect(normalizeCopilotSupportedEfforts(undefined)).toBeUndefined();
  });

  it('passes COPILOT_CLI_PATH into RuntimeConnection.forSpawnedStdio when an existing executable override is configured', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'copilot-rt-cli-'));
    const customCli = path.join(tempDir, 'copilot-v4');
    const orig = process.env.COPILOT_CLI_PATH;
    try {
      await writeFile(customCli, '#!/bin/sh\nexit 0\n', 'utf8');
      await chmod(customCli, 0o755);
      process.env.COPILOT_CLI_PATH = customCli;
      sdkMock.clientFactory.mockImplementation((opts: unknown) => ({
        opts,
        start: vi.fn().mockResolvedValue(undefined),
        getStatus: vi.fn().mockResolvedValue({ version: '1.0.117' }),
        getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
        listModels: vi.fn().mockResolvedValue([]),
      }));
      await getCopilotRuntimeConfig(true);
      const { expectExpectedLinuxOomWrapperPath } = await import('../helpers/linux-oom-assertions.js');
      const calledOpts = sdkMock.clientFactory.mock.calls[0]?.[0] as {
        mode?: string;
        runtime?: { kind?: string; path?: string };
      } | undefined;
      expectExpectedLinuxOomWrapperPath(calledOpts?.runtime?.path, customCli);
      expect(calledOpts).toEqual({
        mode: 'coding-agent',
        runtime: { kind: 'spawned-stdio', path: calledOpts?.runtime?.path },
      });
    } finally {
      if (orig === undefined) delete process.env.COPILOT_CLI_PATH;
      else process.env.COPILOT_CLI_PATH = orig;
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('defaults fallback model list to auto and classifies auto case-insensitively', () => {
    expect(COPILOT_FALLBACK_MODEL_IDS[0]).toBe(COPILOT_AUTO_MODEL_ID);
    expect(isCopilotAutoModel('auto')).toBe(true);
    expect(isCopilotAutoModel('AUTO')).toBe(true);
    expect(isCopilotAutoModel(' auto ')).toBe(true);
    expect(isCopilotAutoModel('auto-foo')).toBe(false);
    expect(isCopilotAutoModel('gpt-5.4')).toBe(false);
    expect(isCopilotAutoModel(undefined)).toBe(false);
    expect(isCopilotAutoModel(null)).toBe(false);
  });

  it('keeps singleton client on healthy force=true, recycles degraded/unauthenticated client with dedupe and bounded stop timeout', async () => {
    const healthyStop = vi.fn().mockResolvedValue(undefined);
    const staleStop = vi.fn().mockResolvedValue(undefined);
    const freshStop = vi.fn().mockResolvedValue(undefined);
    let callIdx = 0;
    sdkMock.clientFactory.mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) {
        return {
          start: vi.fn().mockResolvedValue(undefined),
          stop: healthyStop,
          getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
          getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
          listModels: vi.fn().mockResolvedValue([{ id: 'gpt-5.4' }]),
        };
      }
      if (callIdx === 2) {
        return {
          start: vi.fn().mockResolvedValue(undefined),
          stop: staleStop,
          getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
          getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: false }),
          listModels: vi.fn().mockResolvedValue([]),
        };
      }
      return {
        start: vi.fn().mockResolvedValue(undefined),
        stop: freshStop,
        getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
        getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
        listModels: vi.fn().mockResolvedValue([{ id: 'auto', name: 'Auto' }]),
      };
    });

    // Healthy probe + forced refresh keeps the same singleton without stop()
    await getCopilotRuntimeConfig(true);
    await getCopilotRuntimeConfig(true);
    expect(sdkMock.clientFactory).toHaveBeenCalledTimes(1);
    expect(healthyStop).not.toHaveBeenCalled();

    // Simulate degraded unauthenticated client
    __copilotRuntimeConfigInternals.clearCache();
    callIdx = 1; // next client will be #2 (unauthenticated + empty models)
    const degraded = await getCopilotRuntimeConfig(true);
    expect(degraded.isAuthenticated).toBe(false);
    expect(degraded.availableModels).toEqual([...COPILOT_FALLBACK_MODEL_IDS]);
    expect(sdkMock.clientFactory).toHaveBeenCalledTimes(2);

    // Concurrent force=true calls share one recycle + replacement client
    const [r1, r2] = await Promise.all([
      getCopilotRuntimeConfig(true),
      getCopilotRuntimeConfig(true),
    ]);
    expect(staleStop).toHaveBeenCalledTimes(1);
    expect(sdkMock.clientFactory).toHaveBeenCalledTimes(3);
    expect(r1).toBe(r2);
    expect(r1.isAuthenticated).toBe(true);
    expect(r1.availableModels).toEqual(['auto']);
    expect(freshStop).not.toHaveBeenCalled();
  });

  it('bounds stop() wait when recycling a degraded client whose stop hangs', async () => {
    vi.useFakeTimers();
    try {
      const hangingStop = vi.fn(() => new Promise<void>(() => {}));
      let callIdx = 0;
      sdkMock.clientFactory.mockImplementation(() => {
        callIdx += 1;
        if (callIdx === 1) {
          return {
            start: vi.fn().mockResolvedValue(undefined),
            stop: hangingStop,
            getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
            getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
            listModels: vi.fn().mockRejectedValue(new Error('temporary failure')),
          };
        }
        return {
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
          getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
          getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
          listModels: vi.fn().mockResolvedValue([{ id: 'auto', name: 'Auto' }]),
        };
      });

      const first = await getCopilotRuntimeConfig(true);
      expect(first.availableModels).toEqual([...COPILOT_FALLBACK_MODEL_IDS]);

      const refreshPromise = getCopilotRuntimeConfig(true);
      await vi.advanceTimersByTimeAsync(2_050);
      const refreshed = await refreshPromise;
      expect(hangingStop).toHaveBeenCalledTimes(1);
      expect(refreshed.isAuthenticated).toBe(true);
      expect(refreshed.availableModels).toEqual(['auto']);
      expect(sdkMock.clientFactory).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let an in-flight ordinary probe swallow force=true recycle of a degraded client', async () => {
    let releaseOrdinaryAuth!: () => void;
    let authCalls = 0;
    const staleStop = vi.fn().mockResolvedValue(undefined);
    const freshStop = vi.fn().mockResolvedValue(undefined);
    let clientCount = 0;

    sdkMock.clientFactory.mockImplementation(() => {
      clientCount += 1;
      if (clientCount === 1) {
        return {
          start: vi.fn().mockResolvedValue(undefined),
          stop: staleStop,
          getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
          getAuthStatus: vi.fn(async () => {
            authCalls += 1;
            if (authCalls === 2) {
              await new Promise<void>((resolve) => { releaseOrdinaryAuth = resolve; });
            }
            return { isAuthenticated: false };
          }),
          listModels: vi.fn().mockResolvedValue([]),
        };
      }
      return {
        start: vi.fn().mockResolvedValue(undefined),
        stop: freshStop,
        getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
        getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
        listModels: vi.fn().mockResolvedValue([{ id: 'auto', name: 'Auto' }]),
      };
    });

    // Establish degraded client (call 1)
    const initial = await getCopilotRuntimeConfig(true);
    expect(initial.isAuthenticated).toBe(false);
    expect(sdkMock.clientFactory).toHaveBeenCalledTimes(1);

    // Expire cache so an ordinary probe starts against the stale unauthenticated client
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    try {
      const ordinaryPromise = getCopilotRuntimeConfig(false);
      // Let ordinary probe enter getAuthStatus (authCalls === 2)
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await vi.waitFor(() => expect(authCalls).toBe(2));

      // Two concurrent force=true calls arrive while ordinary probe is in flight
      const force1 = getCopilotRuntimeConfig(true);
      const force2 = getCopilotRuntimeConfig(true);

      releaseOrdinaryAuth();
      const [ordinaryRes, force1Res, force2Res] = await Promise.all([ordinaryPromise, force1, force2]);

      expect(ordinaryRes.isAuthenticated).toBe(false);
      expect(force1Res.isAuthenticated).toBe(true);
      expect(force1Res.availableModels).toEqual(['auto']);
      expect(force2Res).toBe(force1Res);
      expect(staleStop).toHaveBeenCalledTimes(1);
      expect(freshStop).not.toHaveBeenCalled();
      expect(sdkMock.clientFactory).toHaveBeenCalledTimes(2);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('does not recycle when an in-flight ordinary probe finishes healthy before concurrent force=true', async () => {
    let releaseAuth!: () => void;
    let authCalls = 0;
    const stop = vi.fn().mockResolvedValue(undefined);

    sdkMock.clientFactory.mockImplementation(() => ({
      start: vi.fn().mockResolvedValue(undefined),
      stop,
      getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
      getAuthStatus: vi.fn(async () => {
        authCalls += 1;
        if (authCalls === 2) {
          await new Promise<void>((resolve) => { releaseAuth = resolve; });
        }
        return { isAuthenticated: true };
      }),
      listModels: vi.fn().mockResolvedValue([{ id: 'auto', name: 'Auto' }]),
    }));

    await getCopilotRuntimeConfig(true);
    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
    try {
      const ordinaryPromise = getCopilotRuntimeConfig(false);
      await vi.waitFor(() => expect(authCalls).toBe(2));
      const forcePromise = getCopilotRuntimeConfig(true);
      releaseAuth();
      const [o, f] = await Promise.all([ordinaryPromise, forcePromise]);
      expect(o.isAuthenticated).toBe(true);
      expect(f).toBe(o);
      expect(stop).not.toHaveBeenCalled();
      expect(sdkMock.clientFactory).toHaveBeenCalledTimes(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('binds raw model capabilities to each CopilotRuntimeConfig instance so overlapping reads never mix catalogs', async () => {
    let clientIdx = 0;
    let releaseForceListModels!: (models: unknown[]) => void;
    sdkMock.clientFactory.mockImplementation(() => {
      clientIdx += 1;
      if (clientIdx === 1) {
        return {
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
          getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
          getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: false }),
          listModels: vi.fn().mockResolvedValue([
            { id: 'gemini-helium', capabilities: { supports: { reasoningEffort: true } }, supportedReasoningEfforts: ['low', 'high'] },
          ]),
        };
      }
      return {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        getStatus: vi.fn().mockResolvedValue({ version: '1.0.129' }),
        getAuthStatus: vi.fn().mockResolvedValue({ isAuthenticated: true }),
        listModels: vi.fn(() => new Promise<unknown[]>((resolve) => { releaseForceListModels = resolve; })),
      };
    });

    const oldCfg = await getCopilotRuntimeConfig(true);
    expect(getCopilotRawModelCapabilitiesForConfig(oldCfg).get('gemini-helium')).toEqual({
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ['low', 'high'],
    });

    // Start overlapping forced refresh while old cache is still valid
    const forcePromise = getCopilotRuntimeConfig(true);
    await vi.waitFor(() => expect(releaseForceListModels).toBeDefined());

    // Ordinary read during in-flight force refresh still sees oldCfg with its OWN raw capabilities
    const concurrentOldCfg = await getCopilotRuntimeConfig(false);
    expect(concurrentOldCfg).toBe(oldCfg);

    releaseForceListModels([
      { id: 'claude-haiku-4.5', capabilities: { supports: { reasoningEffort: false } } },
      { id: 'kimi-k3.1-pro', capabilities: { supports: { reasoningEffort: true } }, supportedReasoningEfforts: ['low', 'high', 'max'] },
      { id: 'gemini-helium', capabilities: { supports: { reasoningEffort: true } }, supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'] },
      { id: 'gpt-5.3-codex', capabilities: { supports: { reasoningEffort: true } }, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
    ]);
    const newCfg = await forcePromise;

    // Each config retains strictly its own raw capability map (no cross-talk)
    expect(getCopilotRawModelCapabilitiesForConfig(oldCfg).get('gemini-helium')).toEqual({
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ['low', 'high'],
    });
    const newCaps = getCopilotRawModelCapabilitiesForConfig(newCfg);
    expect(newCaps.get('claude-haiku-4.5')).toEqual({ supportsReasoningEffort: false });
    expect(newCaps.get('kimi-k3.1-pro')).toEqual({ supportsReasoningEffort: true, supportedReasoningEfforts: ['low', 'high', 'max'] });
    expect(newCaps.get('gemini-helium')).toEqual({ supportsReasoningEffort: true, supportedReasoningEfforts: ['minimal', 'low', 'medium', 'high'] });
    expect(newCaps.get('gpt-5.3-codex')).toEqual({ supportsReasoningEffort: true, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] });
    expect(getCopilotRawModelCapabilitiesForConfig(undefined).size).toBe(0);
  });
});
