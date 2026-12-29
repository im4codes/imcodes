import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';

const childProcessMock = vi.hoisted(() => {
  type Request = { id?: number; method?: string; params?: Record<string, any> };
  type ChildRecord = {
    child: EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      stdin: Writable;
      killed: boolean;
      kill: (signal?: string) => boolean;
    };
    requests: Request[];
    emits: (msg: Record<string, any>) => void;
  };

  const children: ChildRecord[] = [];

  const spawn = vi.fn(() => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let childRecord!: ChildRecord;
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const lines = chunk.toString().split('\n').filter(Boolean);
        for (const line of lines) {
          const msg = JSON.parse(line) as Request;
          childRecord.requests.push(msg);
          if (msg.method === 'initialize' && typeof msg.id === 'number') {
            childRecord.emits({ id: msg.id, result: { userAgent: 'test' } });
          }
          if (msg.method === 'account/rateLimits/read' && typeof msg.id === 'number') {
            childRecord.emits({
              id: msg.id,
              result: {
                rateLimits: {
                  planType: 'pro',
                  // windowDurationMins: 300 === 5h — verified against the real
                  // app-server response shape (findWindowLeftPercent matches by
                  // duration, not by primary/secondary position).
                  primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_750_000_000_000 },
                  credits: { hasCredits: true, unlimited: false, balance: '4.25' },
                },
              },
            });
          }
          if (msg.method === 'model/list' && typeof msg.id === 'number') {
            if (msg.params?.cursor === 'page-2') {
              childRecord.emits({
                id: msg.id,
                result: {
                  data: [
                    {
                      id: 'mod-2',
                      model: 'gpt-5.4-mini',
                      displayName: 'GPT-5.4 Mini',
                      supportedReasoningEfforts: [],
                      isDefault: false,
                    },
                  ],
                  nextCursor: null,
                },
              });
            } else {
              childRecord.emits({
                id: msg.id,
                result: {
                  data: [
                    {
                      id: 'mod-1',
                      model: 'gpt-5.5',
                      displayName: 'GPT-5.5',
                      supportedReasoningEfforts: ['low', 'medium', 'high'],
                      isDefault: true,
                    },
                  ],
                  nextCursor: 'page-2',
                },
              });
            }
          }
        }
        cb();
      },
    });
    const child = new EventEmitter() as ChildRecord['child'];
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdin = stdin;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      child.emit('exit', 0);
      return true;
    };
    childRecord = {
      child,
      requests: [],
      emits: (msg: Record<string, any>) => {
        stdout.write(`${JSON.stringify(msg)}\n`);
      },
    };
    children.push(childRecord);
    return child;
  });

  return { spawn, children };
});

const providerRegistryMock = vi.hoisted(() => ({
  getProvider: vi.fn(() => undefined),
}));

const contextStoreClientMock = vi.hoisted(() => ({
  run: vi.fn().mockResolvedValue(undefined),
}));

const fsMock = vi.hoisted(() => ({
  readFile: vi.fn(async (_path: string, _enc?: string) => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
}));

vi.mock('node:child_process', () => ({
  spawn: childProcessMock.spawn,
}));

vi.mock('node:fs/promises', () => ({
  readFile: fsMock.readFile,
}));

vi.mock('../../src/util/kill-process-tree.js', () => ({
  killProcessTree: vi.fn(),
}));

vi.mock('../../src/agent/provider-registry.js', () => ({
  getProvider: providerRegistryMock.getProvider,
}));

// codex-runtime-config.ts records a local SQLite snapshot on every real
// refresh, dispatched through the async context-store worker client (never
// the synchronous context-store.js export directly — see
// scripts/lint-no-sync-context-store.mjs). Mocked so this unit test never
// spawns the real worker / touches the real ~/.imcodes SQLite file as a side
// effect of importing it.
vi.mock('../../src/store/context-store-worker-client.js', () => ({
  getContextStoreClient: () => contextStoreClientMock,
}));

import { detectCodexAuthenticated, getCodexRuntimeConfig, getCodexBaseInstructions } from '../../src/agent/codex-runtime-config.js';

describe('getCodexRuntimeConfig', () => {
  beforeEach(() => {
    childProcessMock.spawn.mockClear();
    childProcessMock.children.length = 0;
    providerRegistryMock.getProvider.mockReset();
    providerRegistryMock.getProvider.mockReturnValue(undefined);
    contextStoreClientMock.run.mockReset();
    contextStoreClientMock.run.mockResolvedValue(undefined);
    fsMock.readFile.mockReset();
    fsMock.readFile.mockImplementation(async () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
  });

  it('discovers codex models through app-server pagination and exposes a default model', async () => {
    const config = await getCodexRuntimeConfig(true);
    expect(config.availableModels).toEqual(['gpt-5.5', 'gpt-5.4-mini']);
    expect(config.defaultModel).toBe('gpt-5.5');
    expect(config.models).toEqual([
      { id: 'gpt-5.5', name: 'GPT-5.5', supportsReasoningEffort: true, supportedEffortLevels: ['low', 'medium', 'high'], isDefault: true },
      { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
    ]);
    expect(config.planLabel).toBe('Pro');
    expect(config.isAuthenticated).toBe(true);
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(2);
  });

  it('captures the pay-as-you-go credit balance from account/rateLimits/read and records a local snapshot', async () => {
    const config = await getCodexRuntimeConfig(true);
    expect(config.creditsBalance).toBe('4.25');
    expect(config.creditsHasCredits).toBe(true);
    expect(config.creditsUnlimited).toBe(false);
    expect(contextStoreClientMock.run).toHaveBeenCalledTimes(1);
    expect(contextStoreClientMock.run).toHaveBeenCalledWith('recordCodexCreditSnapshot', [{
      planType: 'pro',
      balance: '4.25',
      hasCredits: true,
      unlimited: false,
      // 100 - usedPercent(12), matched to the 5h bucket by windowDurationMins
      // (300), not by primary/secondary position.
      fiveHourLeftPercent: 88,
      // No secondary window in the fixture — never guessed from position.
      weeklyLeftPercent: undefined,
    }]);
  });

  it('returns codex-cached base_instructions on exact slug match', async () => {
    fsMock.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith('models_cache.json')) {
        return JSON.stringify({
          fetched_at: '2026-04-27T14:27:08.608161Z',
          models: [
            { slug: 'gpt-5.5', base_instructions: 'You are Codex (5.5 prompt) ...' },
            { slug: 'gpt-5.4', base_instructions: 'You are Codex (5.4 prompt) ...' },
            { slug: 'broken-no-prompt', base_instructions: '' },
          ],
        });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    expect(await getCodexBaseInstructions('gpt-5.5')).toBe('You are Codex (5.5 prompt) ...');
    expect(await getCodexBaseInstructions('GPT-5.4')).toBe('You are Codex (5.4 prompt) ...');
  });

  it('falls back to the newest cached prompt when the requested model is not yet in the catalog', async () => {
    // Simulates a brand-new model (e.g. `gpt-5.6`) that codex CLI has not
    // refreshed the catalog for yet. Rather than dropping to a 200-char
    // provider-neutral fallback, we reuse the newest known prompt
    // (models[0] — codex orders newest first) so quality stays close.
    fsMock.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith('models_cache.json')) {
        return JSON.stringify({
          fetched_at: '2026-04-27T14:27:08.608161Z',
          models: [
            { slug: 'gpt-5.5', base_instructions: 'You are Codex (5.5 prompt) ...' },
            { slug: 'gpt-5.4', base_instructions: 'You are Codex (5.4 prompt) ...' },
          ],
        });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    expect(await getCodexBaseInstructions('gpt-5.6')).toBe('You are Codex (5.5 prompt) ...');
    expect(await getCodexBaseInstructions('codex-MiniMax-M2.5'))
      .toBe('You are Codex (5.5 prompt) ...');
    expect(await getCodexBaseInstructions(undefined)).toBe('You are Codex (5.5 prompt) ...');
    expect(await getCodexBaseInstructions('broken-no-prompt'))
      .toBe('You are Codex (5.5 prompt) ...');
  });

  it('returns undefined for every model when models_cache.json is missing or unreadable', async () => {
    // Advance time past the in-memory TTL (30s) so the cache from the
    // previous test does not leak across tests.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60_000);
    try {
      expect(await getCodexBaseInstructions('gpt-5.5')).toBeUndefined();
      expect(await getCodexBaseInstructions('gpt-5.4')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads model_messages.instructions_template when legacy base_instructions is absent (Codex CLI 0.170+)', async () => {
    vi.resetModules();
    const fresh = await import('../../src/agent/codex-runtime-config.js');
    fsMock.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith('models_cache.json')) {
        return JSON.stringify({
          fetched_at: '2026-11-19T06:00:00Z',
          models: [
            {
              slug: 'gpt-6.2-sol',
              model_messages: {
                instructions_template: 'Official GPT-6.2-Sol coding prompt (27 KB)',
                persistent_instructions: 'Persistent addendum that should not be concatenated',
              },
            },
            {
              slug: 'gpt-6-luna',
              base_instructions: '   ',
              model_messages: {
                instructions_template: 'Official GPT-6-Luna coding prompt (18 KB)',
              },
            },
            {
              slug: 'gpt-5.5-legacy',
              base_instructions: 'Legacy top-level base_instructions takes precedence',
              model_messages: {
                instructions_template: 'Should not override non-empty base_instructions',
              },
            },
            {
              slug: 'empty-entry',
              model_messages: {
                instructions_template: '   ',
              },
            },
          ],
        });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    expect(await fresh.getCodexBaseInstructions('gpt-6.2-sol')).toBe('Official GPT-6.2-Sol coding prompt (27 KB)');
    expect(await fresh.getCodexBaseInstructions('GPT-6-LUNA')).toBe('Official GPT-6-Luna coding prompt (18 KB)');
    expect(await fresh.getCodexBaseInstructions('gpt-5.5-legacy')).toBe('Legacy top-level base_instructions takes precedence');
    // Unknown or empty-entry slugs fall back to order[0]'s instructions_template.
    expect(await fresh.getCodexBaseInstructions('gpt-6.3-unknown')).toBe('Official GPT-6.2-Sol coding prompt (27 KB)');
    expect(await fresh.getCodexBaseInstructions('empty-entry')).toBe('Official GPT-6.2-Sol coding prompt (27 KB)');
    expect(await fresh.getCodexBaseInstructions('gpt-6.2-sol')).not.toContain('Persistent addendum');
  });

  it('returns undefined when models_cache.json only has empty instructions_template and no base_instructions', async () => {
    vi.resetModules();
    const fresh = await import('../../src/agent/codex-runtime-config.js');
    fsMock.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith('models_cache.json')) {
        return JSON.stringify({
          models: [
            null,
            { slug: 'no-prompt', model_messages: {} },
            { slug: 'blank-prompt', base_instructions: '', model_messages: { instructions_template: '  ' } },
          ],
        });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    expect(await fresh.getCodexBaseInstructions('no-prompt')).toBeUndefined();
    expect(await fresh.getCodexBaseInstructions('gpt-6.2-sol')).toBeUndefined();
  });

  it('never lets a passive (probe:false) read replace the live catalog a non-forced read returns', async () => {
    // Fresh module: the catalog cache is module state shared across this file.
    vi.resetModules();
    const fresh = await import('../../src/agent/codex-runtime-config.js');
    const { CODEX_MODEL_IDS } = await import('../../src/shared/models/options.js');

    const passive = await fresh.getCodexRuntimeConfig({ probe: false });
    expect(passive.availableModels).toEqual([...CODEX_MODEL_IDS]);
    expect(childProcessMock.spawn).not.toHaveBeenCalled();

    // Session-list/sub-session hydration runs passively all the time; the model
    // picker's non-forced read right after must still reach the live catalog.
    const live = await fresh.getCodexRuntimeConfig(false);
    expect(live.availableModels).toEqual(['gpt-5.5', 'gpt-5.4-mini']);

    // Once a live catalog exists, passive readers see it instead of the fallback.
    expect((await fresh.getCodexRuntimeConfig({ probe: false })).availableModels)
      .toEqual(['gpt-5.5', 'gpt-5.4-mini']);
  });

  it('reads visible models from ~/.codex/models_cache.json only when useFileCatalogOnCold is enabled without spawning or poisoning live cache', async () => {
    vi.resetModules();
    const fresh = await import('../../src/agent/codex-runtime-config.js');
    const { CODEX_MODEL_IDS } = await import('../../src/shared/models/options.js');
    fsMock.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith('models_cache.json')) {
        return JSON.stringify({
          models: [
            {
              slug: 'gpt-6-sol',
              display_name: 'GPT-6-Sol',
              visibility: 'list',
              supported_in_api: false,
            },
            {
              slug: 'gpt-6.3-sol',
              display_name: 'GPT-6.3-Sol',
              visibility: 'list',
              supported_in_api: true,
              supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }],
            },
            {
              slug: 'gpt-reserve',
              display_name: 'GPT-Reserve',
              visibility: 'hide',
              supported_in_api: true,
            },
          ],
        });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    // Ordinary passive callers keep their existing static fallback semantics on cold start.
    const ordinaryPassive = await fresh.getCodexRuntimeConfig({ probe: false });
    expect(ordinaryPassive.availableModels).toEqual([...CODEX_MODEL_IDS]);
    expect(ordinaryPassive.modelCatalogSource).toBe('static-fallback');
    expect(childProcessMock.spawn).not.toHaveBeenCalled();

    // Passive list_models path reads visible cached models (ignoring supported_in_api for OAuth).
    const passiveCatalog = await fresh.getCodexRuntimeConfig({ probe: false, useFileCatalogOnCold: true });
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
    expect(passiveCatalog.availableModels).toEqual(['gpt-6-sol', 'gpt-6.3-sol']);
    expect(passiveCatalog.defaultModel).toBe('gpt-6.3-sol');
    expect(passiveCatalog.modelCatalogSource).toBe('live');
    expect(passiveCatalog.models?.[1]).toMatchObject({
      id: 'gpt-6.3-sol',
      name: 'GPT-6.3-Sol',
      supportsReasoningEffort: true,
      supportedEffortLevels: ['low', 'high', 'ultra'],
    });

    // Live non-forced read still hits app-server instead of being satisfied by cold file snapshot.
    const live = await fresh.getCodexRuntimeConfig(false);
    expect(live.availableModels).toEqual(['gpt-5.5', 'gpt-5.4-mini']);
    expect(live.modelCatalogSource).toBe('live');
    expect(childProcessMock.spawn).toHaveBeenCalled();
  });

  it('respects CODEX_HOME on cold passive catalog read, separates per-path cache, and ignores failed-probe static snapshots', async () => {
    vi.resetModules();
    const fresh = await import('../../src/agent/codex-runtime-config.js');
    const customHome = '/tmp/custom-codex-home-a';
    const customHomeB = '/tmp/custom-codex-home-b';
    fsMock.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.startsWith(customHome) && filePath.endsWith('models_cache.json')) {
        return JSON.stringify({
          models: [
            { slug: 'gpt-6.2-sol', visibility: 'list' },
            { slug: 'gpt-6-sol', visibility: 'list' },
          ],
        });
      }
      if (filePath.startsWith(customHomeB) && filePath.endsWith('models_cache.json')) {
        return JSON.stringify({
          models: [{ slug: 'gpt-6.5-sol', visibility: 'list' }],
        });
      }
      if (filePath.endsWith('models_cache.json')) {
        return JSON.stringify({
          models: [{ slug: 'gpt-6.10-sol', visibility: 'list' }],
        });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const prevCodexHome = process.env.CODEX_HOME;
    try {
      // Failed live probe leaves a static fallback in cache, which must NOT shadow CODEX_HOME disk catalog.
      process.env.CODEX_HOME = customHome;
      childProcessMock.spawn.mockImplementationOnce(() => {
        throw new Error('codex binary missing');
      });
      const failedProbe = await fresh.getCodexRuntimeConfig(true);
      expect(failedProbe.modelCatalogSource).toBe('static-fallback');
      childProcessMock.spawn.mockClear();

      const passiveFromCustomHome = await fresh.getCodexRuntimeConfig({ probe: false, useFileCatalogOnCold: true });
      expect(childProcessMock.spawn).not.toHaveBeenCalled();
      expect(passiveFromCustomHome.availableModels).toEqual(['gpt-6.2-sol', 'gpt-6-sol']);
      expect(passiveFromCustomHome.defaultModel).toBe('gpt-6.2-sol');

      // Switching CODEX_HOME reads the other home's catalog independently without spawn.
      process.env.CODEX_HOME = customHomeB;
      const passiveFromHomeB = await fresh.getCodexRuntimeConfig({ probe: false, useFileCatalogOnCold: true });
      expect(childProcessMock.spawn).not.toHaveBeenCalled();
      expect(passiveFromHomeB.availableModels).toEqual(['gpt-6.5-sol']);
      expect(passiveFromHomeB.defaultModel).toBe('gpt-6.5-sol');

      // Real live probe takes precedence over disk cache for that CODEX_HOME.
      process.env.CODEX_HOME = customHome;
      const liveForCustomHome = await fresh.getCodexRuntimeConfig(true);
      expect(liveForCustomHome.availableModels).toEqual(['gpt-5.5', 'gpt-5.4-mini']);
      const passiveAfterLive = await fresh.getCodexRuntimeConfig({ probe: false, useFileCatalogOnCold: true });
      expect(passiveAfterLive.availableModels).toEqual(['gpt-5.5', 'gpt-5.4-mini']);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it('reuses the connected singleton provider when available', async () => {
    providerRegistryMock.getProvider.mockReturnValue({
      readModelList: vi.fn().mockResolvedValue([
        { id: 'gpt-5.5', name: 'GPT-5.5', isDefault: true },
        { id: 'gpt-5.4-mini' },
      ]),
      readRateLimits: vi.fn().mockResolvedValue({
        planType: 'enterprise',
        credits: { hasCredits: false, unlimited: true, balance: '0' },
      }),
    });

    const config = await getCodexRuntimeConfig(true);
    expect(config.availableModels).toEqual(['gpt-5.5', 'gpt-5.4-mini']);
    expect(config.defaultModel).toBe('gpt-5.5');
    expect(config.planLabel).toBe('Enterprise');
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
    // The singleton path (provider.readRateLimits()) forwards the raw
    // rateLimits payload verbatim — credits flows through it exactly like
    // the one-shot app-server spawn path.
    expect(config.creditsBalance).toBe('0');
    expect(config.creditsUnlimited).toBe(true);
    expect(contextStoreClientMock.run).toHaveBeenCalledWith(
      'recordCodexCreditSnapshot',
      [expect.objectContaining({ balance: '0', hasCredits: false, unlimited: true })],
    );
  });

  it('matches the 5h/weekly window by windowDurationMins, not by primary/secondary position', async () => {
    // Verified against the real account/rateLimits/read response on a live
    // account: once an account is deep into its weekly limit, the top-level
    // `codex` limitId can report the WEEKLY window as `primary` with
    // `secondary: null` — there is no fixed (primary=5h, secondary=weekly)
    // convention. A positional read would mislabel this as the 5h window.
    providerRegistryMock.getProvider.mockReturnValue({
      readRateLimits: vi.fn().mockResolvedValue({
        planType: 'pro',
        primary: { usedPercent: 99, windowDurationMins: 10_080, resetsAt: 1_750_000_000 },
        secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: '0' },
      }),
    });

    await getCodexRuntimeConfig(true);
    expect(contextStoreClientMock.run).toHaveBeenCalledWith(
      'recordCodexCreditSnapshot',
      [expect.objectContaining({
        // 100 - 99, correctly attributed to the weekly bucket by duration.
        weeklyLeftPercent: 1,
        // No window matched the 5h duration — never guessed from position.
        fiveHourLeftPercent: undefined,
      })],
    );
  });

  it('returns isAuthenticated: false when model/list returns a live catalog but Codex is logged out', async () => {
    vi.resetModules();
    const fresh = await import('../../src/agent/codex-runtime-config.js');
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevCodexKey = process.env.CODEX_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.CODEX_API_KEY;
    providerRegistryMock.getProvider.mockReturnValue({
      readModelList: vi.fn().mockResolvedValue([
        { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', isDefault: true },
      ]),
      readRateLimits: vi.fn().mockResolvedValue({}),
      readAccount: vi.fn().mockResolvedValue({
        account: null,
        requiresOpenaiAuth: true,
      }),
    });
    try {
      const cfg = await fresh.getCodexRuntimeConfig(true);
      expect(cfg.modelCatalogSource).toBe('live');
      expect(cfg.availableModels).toEqual(['gpt-6.3-astra']);
      expect(cfg.isAuthenticated).toBe(false);
    } finally {
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevCodexKey === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = prevCodexKey;
    }
  });

  it('probes account/read via app-server when live catalog exists without local auth evidence', async () => {
    vi.resetModules();
    const fresh = await import('../../src/agent/codex-runtime-config.js');
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevCodexKey = process.env.CODEX_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.CODEX_API_KEY;
    // Override spawn so rateLimits returns empty and account/read reports logged-out.
    const originalImpl = childProcessMock.spawn.getMockImplementation();
    childProcessMock.spawn.mockImplementation(() => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = new EventEmitter() as any;
      child.stdout = stdout;
      child.stderr = stderr;
      child.killed = false;
      child.kill = () => { child.killed = true; child.emit('exit', 0); return true; };
      child.stdin = new Writable({
        write(chunk, _enc, cb) {
          for (const line of chunk.toString().split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.method === 'initialize') {
              stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: 'test' } })}\n`);
            } else if (msg.method === 'model/list') {
              stdout.write(`${JSON.stringify({
                id: msg.id,
                result: { data: [{ id: 'gpt-6.3-astra', model: 'gpt-6.3-astra', isDefault: true }], nextCursor: null },
              })}\n`);
            } else if (msg.method === 'account/rateLimits/read') {
              stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'account/read') {
              stdout.write(`${JSON.stringify({ id: msg.id, result: { account: null, requiresOpenaiAuth: true } })}\n`);
            }
          }
          cb();
        },
      });
      return child;
    });
    try {
      const cfg = await fresh.getCodexRuntimeConfig(true);
      expect(cfg.modelCatalogSource).toBe('live');
      expect(cfg.isAuthenticated).toBe(false);
    } finally {
      if (originalImpl) childProcessMock.spawn.mockImplementation(originalImpl);
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevCodexKey === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = prevCodexKey;
    }
  });

  it('recognizes all genuine Codex auth methods offline and rejects empty auth states', () => {
    expect(detectCodexAuthenticated({ authFile: { hasAuthCredentials: false }, env: {} })).toBe(false);
    expect(detectCodexAuthenticated({ authFile: { hasAuthCredentials: true }, env: {} })).toBe(true);
    expect(detectCodexAuthenticated({ authFile: { hasAuthCredentials: false }, env: { OPENAI_API_KEY: 'sk-test' } })).toBe(true);
    expect(detectCodexAuthenticated({ authFile: { hasAuthCredentials: false }, env: { CODEX_API_KEY: 'cx-test' } })).toBe(true);
    expect(detectCodexAuthenticated({
      authFile: { hasAuthCredentials: false },
      env: {},
      accountProbe: { account: { type: 'chatgpt' }, requiresOpenaiAuth: true },
    })).toBe(true);
    expect(detectCodexAuthenticated({
      authFile: { hasAuthCredentials: false },
      env: {},
      accountProbe: { account: null, requiresOpenaiAuth: false },
    })).toBe(true);
    expect(detectCodexAuthenticated({
      authFile: { hasAuthCredentials: false },
      env: {},
      rateLimits: { planType: 'plus' },
    })).toBe(true);
    expect(detectCodexAuthenticated({
      authFile: { hasAuthCredentials: true },
      env: {},
      accountProbe: { account: null, requiresOpenaiAuth: true },
    })).toBe(true);
    expect(detectCodexAuthenticated({
      authFile: { hasAuthCredentials: false },
      env: {},
      rateLimits: { planType: 'pro' },
      accountProbe: { account: null, requiresOpenaiAuth: true },
    })).toBe(true);
    expect(detectCodexAuthenticated({
      authFile: { hasAuthCredentials: false },
      env: {},
      accountProbe: { account: null, requiresOpenaiAuth: true },
    })).toBe(false);
  });

  it('reads auth credentials from custom CODEX_HOME auth.json offline', async () => {
    vi.resetModules();
    const fresh = await import('../../src/agent/codex-runtime-config.js');
    const prevCodexHome = process.env.CODEX_HOME;
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevCodexKey = process.env.CODEX_API_KEY;
    const customHome = '/tmp/codex-auth-home';
    process.env.CODEX_HOME = customHome;
    delete process.env.OPENAI_API_KEY;
    delete process.env.CODEX_API_KEY;
    fsMock.readFile.mockImplementation(async (filePath: string) => {
      if (filePath.startsWith(customHome) && filePath.endsWith('auth.json')) {
        return JSON.stringify({ OPENAI_API_KEY: 'sk-from-auth-json' });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    providerRegistryMock.getProvider.mockReturnValue({
      readModelList: vi.fn().mockResolvedValue([{ id: 'gpt-6.3-astra', isDefault: true }]),
      readRateLimits: vi.fn().mockResolvedValue(undefined),
      readAccount: vi.fn().mockResolvedValue({ account: null, requiresOpenaiAuth: true }),
    });
    try {
      const cfg = await fresh.getCodexRuntimeConfig(true);
      expect(cfg.isAuthenticated).toBe(true);
      expect(providerRegistryMock.getProvider()!.readAccount).not.toHaveBeenCalled();
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevCodexKey === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = prevCodexKey;
    }
  });

  it('still probes account/read when model/list is empty/failed and rateLimits are empty (authenticated vs logged-out)', async () => {
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevCodexKey = process.env.CODEX_API_KEY;
    const originalImpl = childProcessMock.spawn.getMockImplementation();
    delete process.env.OPENAI_API_KEY;
    delete process.env.CODEX_API_KEY;

    const makeSpawn = (accountResult: Record<string, unknown>) => () => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = new EventEmitter() as any;
      child.stdout = stdout;
      child.stderr = stderr;
      child.killed = false;
      child.kill = () => { child.killed = true; child.emit('exit', 0); return true; };
      child.stdin = new Writable({
        write(chunk, _enc, cb) {
          for (const line of chunk.toString().split('\n').filter(Boolean)) {
            const msg = JSON.parse(line);
            if (msg.method === 'initialize') {
              stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: 'test' } })}\n`);
            } else if (msg.method === 'model/list') {
              stdout.write(`${JSON.stringify({ id: msg.id, result: { data: [], nextCursor: null } })}\n`);
            } else if (msg.method === 'account/rateLimits/read') {
              stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'account/read') {
              stdout.write(`${JSON.stringify({ id: msg.id, result: accountResult })}\n`);
            }
          }
          cb();
        },
      });
      return child;
    };

    try {
      // Case A: model/list empty, rateLimits empty, account/read authenticated -> true
      vi.resetModules();
      childProcessMock.spawn.mockImplementation(makeSpawn({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true }));
      const modAuthed = await import('../../src/agent/codex-runtime-config.js');
      const passive = await modAuthed.getCodexRuntimeConfig({ probe: false });
      expect(passive.modelCatalogSource).toBe('static-fallback');
      expect(childProcessMock.spawn).not.toHaveBeenCalled();

      const authedCfg = await modAuthed.getCodexRuntimeConfig(true);
      expect(authedCfg.modelCatalogSource).toBe('static-fallback');
      expect(authedCfg.isAuthenticated).toBe(true);

      // Case B: model/list empty, rateLimits empty, account/read logged out -> false
      vi.resetModules();
      childProcessMock.spawn.mockImplementation(makeSpawn({ account: null, requiresOpenaiAuth: true }));
      const modLoggedOut = await import('../../src/agent/codex-runtime-config.js');
      const loggedOutCfg = await modLoggedOut.getCodexRuntimeConfig(true);
      expect(loggedOutCfg.modelCatalogSource).toBe('static-fallback');
      expect(loggedOutCfg.isAuthenticated).toBe(false);
    } finally {
      if (originalImpl) childProcessMock.spawn.mockImplementation(originalImpl);
      if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAi;
      if (prevCodexKey === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = prevCodexKey;
    }
  });
});
