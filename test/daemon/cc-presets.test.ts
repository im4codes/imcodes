import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  home: '',
}));

const loggerWarn = vi.hoisted(() => vi.fn());

vi.mock('../../src/util/logger.js', () => ({
  default: {
    warn: loggerWarn,
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => state.home,
  };
});

describe('cc presets', () => {
  beforeEach(async () => {
    loggerWarn.mockClear();
    state.home = await mkdtemp(join(tmpdir(), 'imcodes-cc-presets-'));
    vi.stubEnv('HOME', state.home);
    vi.stubEnv('USERPROFILE', state.home);
    vi.stubEnv('IMCODES_HOME', join(state.home, '.imcodes'));
    await mkdir(join(state.home, '.imcodes'), { recursive: true });
    await writeFile(
      join(state.home, '.imcodes', 'cc-presets.json'),
      JSON.stringify([
        {
          name: 'minimax',
          env: {
            ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'test-token',
            ANTHROPIC_MODEL: 'MiniMax-M2.7',
          },
          contextWindow: 200000,
        },
      ]),
      'utf8',
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
    if (state.home) await rm(state.home, { recursive: true, force: true });
    state.home = '';
  });

  it('matches preset names case-insensitively', async () => {
    const { getPreset } = await import('../../src/daemon/cc-presets.js');

    await expect(getPreset('minimax')).resolves.toMatchObject({ name: 'minimax' });
    await expect(getPreset('MiniMax')).resolves.toMatchObject({ name: 'minimax' });
  });

  it('upgrades the legacy MiniMax-M3 200K preset window to 1M', async () => {
    const { savePresets, getPreset, resolvePresetEnv } = await import('../../src/daemon/cc-presets.js');

    await savePresets([{
      name: 'minimax',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
        ANTHROPIC_MODEL: 'MiniMax-M3',
      },
      defaultModel: 'MiniMax-M3',
      contextWindow: 200_000,
    }]);

    await expect(getPreset('minimax')).resolves.toMatchObject({
      contextWindow: 1_000_000,
    });
    await expect(resolvePresetEnv('minimax')).resolves.toMatchObject({
      IMCODES_CONTEXT_WINDOW: '1000000',
    });
  });

  it('resolves env and context hints for mixed-case preset names', async () => {
    const { resolvePresetEnv } = await import('../../src/daemon/cc-presets.js');

    await expect(resolvePresetEnv('MiniMax')).resolves.toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'test-token',
      ANTHROPIC_API_KEY: 'test-token',
      ANTHROPIC_MODEL: 'MiniMax-M2.7',
      ANTHROPIC_SMALL_FAST_MODEL: 'MiniMax-M2.7',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'MiniMax-M2.7',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'MiniMax-M2.7',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'MiniMax-M2.7',
      IMCODES_CONTEXT_WINDOW: '200000',
    });
  });

  it('applies a per-session model across the provider model aliases and runtime prompt', async () => {
    const { resolvePresetEnv, getPresetTransportOverrides } = await import('../../src/daemon/cc-presets.js');

    await expect(resolvePresetEnv('MiniMax', undefined, 'MiniMax-M3')).resolves.toMatchObject({
      ANTHROPIC_MODEL: 'MiniMax-M3',
      ANTHROPIC_SMALL_FAST_MODEL: 'MiniMax-M3',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'MiniMax-M3',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'MiniMax-M3',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'MiniMax-M3',
    });
    const overrides = await getPresetTransportOverrides('MiniMax', 'MiniMax-M3');
    expect(overrides).toMatchObject({
      model: 'MiniMax-M3',
      systemPrompt: expect.stringContaining('Authoritative runtime model: MiniMax-M3.'),
    });
    expect(overrides.systemPrompt).toContain('They never override Claude Code tool definitions, input schemas, required parameters, enums, or defaults.');
    expect(overrides.systemPrompt).toContain('Follow every provided tool input schema exactly and never omit required fields.');
    expect(overrides.systemPrompt).not.toContain('override any generic Claude Code tool schema');
  });

  it('discovers and persists every page from the Anthropic-compatible models API', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            { id: 'MiniMax-M3', display_name: 'MiniMax M3' },
            { id: 'MiniMax-M2.7' },
          ],
          has_more: true,
          last_id: 'MiniMax-M2.7',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            { id: 'MiniMax-M2.7' },
            { id: 'MiniMax-M2.7-highspeed' },
          ],
          has_more: false,
        }),
      });
    vi.stubGlobal('fetch', fetchMock);
    const { refreshPresetModels, getPreset } = await import('../../src/daemon/cc-presets.js');

    const catalog = await refreshPresetModels('MiniMax');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = new URL(String(fetchMock.mock.calls[0][0]));
    const secondUrl = new URL(String(fetchMock.mock.calls[1][0]));
    expect(`${firstUrl.origin}${firstUrl.pathname}`).toBe('https://api.minimax.io/anthropic/v1/models');
    expect(firstUrl.searchParams.get('limit')).toBe('1000');
    expect(secondUrl.searchParams.get('after_id')).toBe('MiniMax-M2.7');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: {
        'x-api-key': 'test-token',
        'anthropic-version': '2023-06-01',
      },
    });
    expect(catalog.models).toEqual([
      { id: 'MiniMax-M3', name: 'MiniMax M3' },
      { id: 'MiniMax-M2.7' },
      { id: 'MiniMax-M2.7-highspeed' },
    ]);
    expect(catalog.defaultModel).toBe('MiniMax-M2.7');
    await expect(getPreset('minimax')).resolves.toMatchObject({
      env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
      availableModels: catalog.models,
    });
  });

  it('preserves an authenticated models endpoint error instead of masking it with a fallback 404', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
    });
    vi.stubGlobal('fetch', fetchMock);
    const { discoverPresetModels, getPreset } = await import('../../src/daemon/cc-presets.js');
    const preset = await getPreset('MiniMax');

    await expect(discoverPresetModels(preset!)).rejects.toThrow('HTTP 401 Unauthorized');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toContain('/anthropic/v1/models');
  });

  it('builds qwen transport config for anthropic-compatible presets', async () => {
    const { getQwenPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

    const result = await getQwenPresetTransportConfig('MiniMax');
    expect(result).toMatchObject({
      env: {
        ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
        ANTHROPIC_API_KEY: 'test-token',
        ANTHROPIC_MODEL: 'MiniMax-M2.7',
        // qwen CLI reads OPENAI_BASE_URL / OPENAI_API_KEY for --auth-type anthropic
        OPENAI_BASE_URL: 'https://api.minimax.io/anthropic',
        OPENAI_API_KEY: 'test-token',
      },
      model: 'MiniMax-M2.7',
      settings: {
        security: { auth: { selectedType: 'anthropic' } },
        model: { name: 'MiniMax-M2.7' },
        modelProviders: {
          anthropic: [
            {
              id: 'MiniMax-M2.7',
              name: 'MiniMax-M2.7',
              envKey: 'ANTHROPIC_API_KEY',
              baseUrl: 'https://api.minimax.io/anthropic',
              generationConfig: {
                contextWindowSize: 200000,
              },
            },
          ],
        },
      },
    });
    // Identity-override systemPrompt must pin the authoritative model and
    // explicitly deny the Qwen identity baked into the qwen CLI wrapper.
    expect(result.systemPrompt).toBeDefined();
    expect(result.systemPrompt).toContain('MiniMax-M2.7');
    expect(result.systemPrompt).toContain('https://api.minimax.io/anthropic');
    expect(result.systemPrompt).toMatch(/not running on Qwen/i);
  });

  it('routes a deliberately selected model from the preset catalog', async () => {
    const { getQwenPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

    const result = await getQwenPresetTransportConfig('MiniMax', 'MiniMax-M2.5');

    expect(result.model).toBe('MiniMax-M2.5');
    expect(result.env).toMatchObject({ ANTHROPIC_MODEL: 'MiniMax-M2.5' });
    expect(result.settings).toMatchObject({ model: { name: 'MiniMax-M2.5' } });
    expect(result.systemPrompt).toContain('MiniMax-M2.5');
  });

  it('builds a dsh route config without placing the preset key in generic env', async () => {
    const { getDshPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

    const result = await getDshPresetTransportConfig('MiniMax');
    expect(result).toMatchObject({
      env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
      model: 'MiniMax-M2.7',
      contextWindow: 200_000,
      llm: {
        provider: 'minimax',
        model: 'MiniMax-M2.7',
        baseUrl: 'https://api.minimax.io/anthropic',
        apiKey: 'test-token',
        contextWindow: 200_000,
      },
    });
    expect(result.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(result.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
  });

  it('builds a Pi provider route without exposing the preset key in argv or generic env', async () => {
    const { getPiPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

    const result = await getPiPresetTransportConfig('MiniMax');
    expect(result).toMatchObject({
      env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
      model: 'MiniMax-M2.7',
      contextWindow: 200_000,
      piLlm: {
        provider: 'minimax',
        model: 'MiniMax-M2.7',
        baseUrl: 'https://api.minimax.io/anthropic',
        apiKey: 'test-token',
        contextWindow: 200_000,
      },
    });
    expect(result.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(result.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
  });

  it('builds Kimi preset transport config for Anthropic and OpenAI presets without leaking secrets in env', async () => {
    const { savePresets, getKimiPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

    const anthropicRes = await getKimiPresetTransportConfig('MiniMax', 'MiniMax-M2.7');
    expect(anthropicRes).toMatchObject({
      env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
      model: 'MiniMax-M2.7',
      contextWindow: 200_000,
      kimiLlm: {
        provider: 'minimax',
        providerType: 'anthropic',
        model: 'MiniMax-M2.7',
        baseUrl: 'https://api.minimax.io/anthropic',
        apiKey: 'test-token',
        contextWindow: 200_000,
      },
    });
    expect(anthropicRes?.kimiLlm.models).toEqual([
      expect.objectContaining({ id: 'MiniMax-M2.7', contextWindow: 200_000 }),
    ]);
    expect(anthropicRes?.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(anthropicRes?.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(anthropicRes?.env).not.toHaveProperty('KIMI_API_KEY');

    await savePresets([
      {
        name: 'GLM-OpenAI',
        env: {
          OPENAI_BASE_URL: 'https://open.bigmodel.cn/api/paas/v4',
          OPENAI_API_KEY: 'oa-secret-123',
          OPENAI_MODEL: 'glm-5.3',
        },
        authType: 'openai',
        defaultModel: 'glm-5.3',
        contextWindow: 1_000_000,
        availableModels: [
          { id: 'glm-5.3-flash', label: 'GLM-5.3-Flash' },
          { id: 'glm-5.3', label: 'GLM-5.3' },
        ],
      },
    ]);

    const openaiRes = await getKimiPresetTransportConfig('GLM-OpenAI', 'glm-5.3-flash');
    expect(openaiRes).toMatchObject({
      model: 'glm-5.3-flash',
      contextWindow: 1_000_000,
      kimiLlm: {
        provider: 'glm-openai',
        providerType: 'openai_legacy',
        model: 'glm-5.3-flash',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKey: 'oa-secret-123',
        contextWindow: 1_000_000,
      },
    });
    expect(openaiRes?.kimiLlm.models.map((m) => m.id)).toEqual(['glm-5.3-flash', 'glm-5.3']);
    expect(openaiRes?.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(openaiRes?.env).not.toHaveProperty('KIMI_API_KEY');

    // Legacy OPENAI_BASE_URL-only preset without authType MUST resolve to openai_legacy (not anthropic)
    await savePresets([
      {
        name: 'LegacyOpenAIOnly',
        env: {
          OPENAI_BASE_URL: 'https://legacy-openai.invalid/v1',
          OPENAI_API_KEY: 'oa-legacy-key',
          OPENAI_MODEL: 'legacy-oai-model',
        },
        defaultModel: 'legacy-oai-model',
      },
      {
        name: 'AnthropicOnly',
        env: {
          ANTHROPIC_BASE_URL: 'https://anthropic-only.invalid/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'anth-only-key',
          ANTHROPIC_MODEL: 'anth-model',
        },
        defaultModel: 'anth-model',
      },
    ]);

    const legacyOpenAiRes = await getKimiPresetTransportConfig('LegacyOpenAIOnly');
    expect(legacyOpenAiRes?.kimiLlm).toMatchObject({
      providerType: 'openai_legacy',
      baseUrl: 'https://legacy-openai.invalid/v1',
      apiKey: 'oa-legacy-key',
      model: 'legacy-oai-model',
    });

    const anthOnlyRes = await getKimiPresetTransportConfig('AnthropicOnly');
    expect(anthOnlyRes?.kimiLlm).toMatchObject({
      providerType: 'anthropic',
      baseUrl: 'https://anthropic-only.invalid/anthropic',
      apiKey: 'anth-only-key',
      model: 'anth-model',
    });
  });

  it('clamps a previous provider model to the newly selected preset catalogue', async () => {
    const { selectPresetModel } = await import('../../src/daemon/cc-presets.js');
    const nextPreset = {
      env: { ANTHROPIC_MODEL: 'next-default' },
      defaultModel: 'next-default',
      availableModels: [{ id: 'shared-model' }, { id: 'next-default' }],
    };

    expect(selectPresetModel(nextPreset, 'old-provider-only')).toBe('next-default');
    // A deliberately selected overlapping id is valid inside this preset; the
    // web route-identity hook is responsible for resetting it at switch time.
    expect(selectPresetModel(nextPreset, 'shared-model')).toBe('shared-model');
  });

  it('uses discovered compatible-api models when building qwen transport config', async () => {
    const { savePresets, getQwenPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

    await savePresets([
      {
        name: 'minimax',
        env: {
          ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'test-token',
          ANTHROPIC_MODEL: 'MiniMax-M2.7',
        },
        defaultModel: 'MiniMax-M2.7',
        availableModels: [
          { id: 'MiniMax-M2.7', name: 'MiniMax M2.7' },
          { id: 'MiniMax-Text-01' },
        ],
      },
    ]);

    const result = await getQwenPresetTransportConfig('minimax');
    expect(result.model).toBe('MiniMax-M2.7');
    expect(result.availableModels).toEqual(['MiniMax-M2.7', 'MiniMax-Text-01']);
    expect(result.settings).toMatchObject({
      model: { name: 'MiniMax-M2.7' },
      modelProviders: {
        anthropic: [
          expect.objectContaining({ id: 'MiniMax-M2.7', name: 'MiniMax M2.7' }),
          expect.objectContaining({ id: 'MiniMax-Text-01', name: 'MiniMax-Text-01' }),
        ],
      },
    });
  });

  it('keeps the preset-pinned model authoritative when discovered models are stale', async () => {
    const { savePresets, getQwenPresetTransportConfig, getPresetAvailableModelIds } = await import('../../src/daemon/cc-presets.js');

    await savePresets([
      {
        name: 'minimax',
        env: {
          ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'test-token',
          ANTHROPIC_MODEL: 'MiniMax-M2.7',
        },
        defaultModel: 'stale-discovered-default',
        availableModels: [
          { id: 'stale-discovered-default' },
          { id: 'MiniMax-Text-01' },
        ],
      },
    ]);

    const result = await getQwenPresetTransportConfig('MiniMax');
    expect(getPresetAvailableModelIds({
      env: { ANTHROPIC_MODEL: 'MiniMax-M2.7' },
      defaultModel: 'stale-discovered-default',
      availableModels: [{ id: 'MiniMax-Text-01' }],
    })).toEqual(['MiniMax-M2.7', 'stale-discovered-default', 'MiniMax-Text-01']);
    expect(result.model).toBe('MiniMax-M2.7');
    expect(result.availableModels).toEqual(['MiniMax-M2.7', 'stale-discovered-default', 'MiniMax-Text-01']);
    expect(result.settings).toMatchObject({
      model: { name: 'MiniMax-M2.7' },
      modelProviders: {
        anthropic: [
          expect.objectContaining({ id: 'MiniMax-M2.7' }),
          expect.objectContaining({ id: 'stale-discovered-default' }),
          expect.objectContaining({ id: 'MiniMax-Text-01' }),
        ],
      },
    });
  });

  it('deduplicates preset names case-insensitively and keeps the last saved reference', async () => {
    const { savePresets, loadPresets, getPreset } = await import('../../src/daemon/cc-presets.js');

    await savePresets([
      {
        name: 'minimax',
        env: { ANTHROPIC_BASE_URL: 'https://old.example', ANTHROPIC_MODEL: 'old-model' },
      },
      {
        name: 'MiniMax',
        env: { ANTHROPIC_BASE_URL: 'https://new.example', ANTHROPIC_MODEL: 'new-model' },
      },
    ]);

    expect(await loadPresets()).toHaveLength(1);
    await expect(getPreset('minimax')).resolves.toMatchObject({
      name: 'MiniMax',
      env: { ANTHROPIC_BASE_URL: 'https://new.example', ANTHROPIC_MODEL: 'new-model' },
    });
  });

  describe('undiscovered preset model guard', () => {
    // Anthropic-compatible third-party endpoints accept an unknown model id
    // without an error and silently serve their own default, so a typo like
    // `MiniMax-M.27` (for `MiniMax-M2.7`) otherwise runs invisibly on the
    // wrong model.
    async function writePreset(model: string, availableModels?: { id: string }[]): Promise<void> {
      await writeFile(
        join(state.home, '.imcodes', 'cc-presets.json'),
        JSON.stringify([{
          name: 'mm',
          env: { ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic', ANTHROPIC_MODEL: model },
          ...(availableModels ? { availableModels } : {}),
        }]),
        'utf8',
      );
    }

    const undiscoveredWarnings = () => loggerWarn.mock.calls.filter(
      (call) => typeof call[1] === 'string' && call[1].includes('discovered model list'),
    );

    it('warns when the configured model is not among the discovered models', async () => {
      await writePreset('MiniMax-M.27', [{ id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }]);
      const { getPresetTransportOverrides } = await import('../../src/daemon/cc-presets.js');

      await getPresetTransportOverrides('mm');

      expect(undiscoveredWarnings()).toHaveLength(1);
      expect(undiscoveredWarnings()[0][0]).toMatchObject({
        preset: 'mm',
        configuredModel: 'MiniMax-M.27',
      });
    });

    it('warns only once per preset/model pair', async () => {
      await writePreset('MiniMax-M.27', [{ id: 'MiniMax-M2.7' }]);
      const { getPresetTransportOverrides } = await import('../../src/daemon/cc-presets.js');

      await getPresetTransportOverrides('mm');
      await getPresetTransportOverrides('mm');
      await getPresetTransportOverrides('mm');

      expect(undiscoveredWarnings()).toHaveLength(1);
    });

    it('stays quiet when the configured model is discovered', async () => {
      await writePreset('MiniMax-M2.7', [{ id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }]);
      const { getPresetTransportOverrides } = await import('../../src/daemon/cc-presets.js');

      await getPresetTransportOverrides('mm');

      expect(undiscoveredWarnings()).toHaveLength(0);
    });

    it('stays quiet when the provider advertised no models (nothing to check against)', async () => {
      await writePreset('some-custom-model');
      const { getPresetTransportOverrides } = await import('../../src/daemon/cc-presets.js');

      await getPresetTransportOverrides('mm');

      expect(undiscoveredWarnings()).toHaveLength(0);
    });
  });

  describe('OpenAI-compatible presets and Codex transport config', () => {
    it('builds codex transport config for anthropic preset (cross-protocol alignment)', async () => {
      const { getCodexPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

      const result = await getCodexPresetTransportConfig('MiniMax');
      expect(result).toMatchObject({
        model: 'MiniMax-M2.7',
        contextWindow: 200_000,
        env: expect.objectContaining({
          OPENAI_BASE_URL: 'https://api.minimax.io/v1',
          OPENAI_API_KEY: 'test-token',
          OPENAI_MODEL: 'MiniMax-M2.7',
          CODEX_BASE_URL: 'https://api.minimax.io/v1',
          CODEX_API_KEY: 'test-token',
          CODEX_MODEL: 'MiniMax-M2.7',
          ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
          ANTHROPIC_API_KEY: 'test-token',
          ANTHROPIC_MODEL: 'MiniMax-M2.7',
        }),
        codexModelProvider: {
          providerId: 'minimax',
          baseUrl: 'https://api.minimax.io/v1',
          apiKey: 'test-token',
          wireApi: 'responses',
        },
      });
      expect(result.systemPrompt).toContain('MiniMax');
      expect(result.systemPrompt).toContain('Authoritative runtime model: MiniMax-M2.7');
    });

    it('builds codex transport config for native openai preset', async () => {
      const { savePresets, getCodexPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

      await savePresets([
        {
          name: 'minimax-openai',
          authType: 'openai',
          env: {
            OPENAI_BASE_URL: 'https://api.minimax.chat/v1',
            OPENAI_API_KEY: 'openai-test-key',
            OPENAI_MODEL: 'MiniMax-Text-01',
          },
          contextWindow: 128_000,
          defaultModel: 'MiniMax-Text-01',
        },
      ]);

      const result = await getCodexPresetTransportConfig('minimax-openai');
      expect(result).toMatchObject({
        model: 'MiniMax-Text-01',
        contextWindow: 128_000,
        env: expect.objectContaining({
          OPENAI_BASE_URL: 'https://api.minimax.chat/v1',
          OPENAI_API_KEY: 'openai-test-key',
          OPENAI_MODEL: 'MiniMax-Text-01',
          CODEX_BASE_URL: 'https://api.minimax.chat/v1',
          CODEX_API_KEY: 'openai-test-key',
          CODEX_MODEL: 'MiniMax-Text-01',
        }),
        codexModelProvider: {
          providerId: 'minimax-openai',
          baseUrl: 'https://api.minimax.chat/v1',
          apiKey: 'openai-test-key',
          wireApi: 'responses',
        },
      });
      expect(result.systemPrompt).toContain('MiniMax');
    });

    it('discovers models from OpenAI-compatible endpoint with Bearer auth', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            { id: 'MiniMax-Text-01', name: 'MiniMax Text 01' },
            { id: 'MiniMax-VL-01' },
          ],
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      const { savePresets, refreshPresetModels, getPreset } = await import('../../src/daemon/cc-presets.js');

      await savePresets([
        {
          name: 'custom-openai',
          authType: 'openai',
          env: {
            OPENAI_BASE_URL: 'https://api.example.com/v1',
            OPENAI_API_KEY: 'sk-bearer-token',
            OPENAI_MODEL: 'MiniMax-Text-01',
          },
          defaultModel: 'MiniMax-Text-01',
        },
      ]);

      const catalog = await refreshPresetModels('custom-openai');

      expect(fetchMock).toHaveBeenCalledOnce();
      const call = fetchMock.mock.calls[0];
      const url = String(call[0]);
      expect(url).toBe('https://api.example.com/v1/models');
      expect(call[1]).toMatchObject({
        headers: {
          Authorization: 'Bearer sk-bearer-token',
        },
      });
      expect(catalog.models).toEqual([
        { id: 'MiniMax-Text-01', name: 'MiniMax Text 01' },
        { id: 'MiniMax-VL-01' },
      ]);
      expect(catalog.defaultModel).toBe('MiniMax-Text-01');

      const saved = await getPreset('custom-openai');
      expect(saved?.authType).toBe('openai');
      expect(saved?.availableModels).toHaveLength(2);
    });

    it('handles 401 error from OpenAI-compatible model discovery without swallowing error', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
      });
      vi.stubGlobal('fetch', fetchMock);

      const { savePresets, discoverPresetModels, getPreset } = await import('../../src/daemon/cc-presets.js');

      await savePresets([
        {
          name: 'unauth-openai',
          authType: 'openai',
          env: {
            OPENAI_BASE_URL: 'https://api.example.com/v1',
            OPENAI_API_KEY: 'invalid-key',
          },
        },
      ]);

      const preset = await getPreset('unauth-openai');
      await expect(discoverPresetModels(preset!)).rejects.toThrow('HTTP 401 Unauthorized');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0][1]).toMatchObject({
        headers: { Authorization: 'Bearer invalid-key' },
      });
    });
  });

  it('passes availableModels and openai authType to both DSH and Pi preset transport configs without leaking keys in env', async () => {
    const { savePresets, getDshPresetTransportConfig, getPiPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');
    await savePresets([
      {
        name: 'openai-compat',
        authType: 'openai',
        env: {
          OPENAI_BASE_URL: 'https://open.example.com/v1',
          OPENAI_API_KEY: 'sk-openai-only-secret',
          OPENAI_MODEL: 'model-a',
        },
        availableModels: [{ id: 'model-a' }, { id: 'model-b' }],
        contextWindow: 128_000,
      },
    ]);

    const dsh = await getDshPresetTransportConfig('openai-compat', 'model-b');
    expect(dsh).toMatchObject({
      env: { ANTHROPIC_MODEL: 'model-b', OPENAI_MODEL: 'model-b' },
      model: 'model-b',
      availableModels: ['model-a', 'model-b'],
      llm: {
        provider: 'openai-compat',
        model: 'model-b',
        authType: 'openai',
        availableModels: ['model-a', 'model-b'],
        baseUrl: 'https://open.example.com/v1',
        apiKey: 'sk-openai-only-secret',
        contextWindow: 128_000,
      },
    });
    expect(dsh.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(dsh.env).not.toHaveProperty('ANTHROPIC_API_KEY');

    const pi = await getPiPresetTransportConfig('openai-compat', 'model-b');
    expect(pi).toMatchObject({
      env: { ANTHROPIC_MODEL: 'model-b', OPENAI_MODEL: 'model-b' },
      model: 'model-b',
      availableModels: ['model-a', 'model-b'],
      piLlm: {
        provider: 'openai-compat',
        model: 'model-b',
        authType: 'openai',
        availableModels: ['model-a', 'model-b'],
        baseUrl: 'https://open.example.com/v1',
        apiKey: 'sk-openai-only-secret',
        contextWindow: 128_000,
      },
    });
    expect(pi.env).not.toHaveProperty('OPENAI_API_KEY');
    expect(pi.env).not.toHaveProperty('ANTHROPIC_API_KEY');
  });

  it('omits retired DuckDuckGo default initMessage, strips legacy persisted copies, and keeps custom messages', async () => {
    const { RETIRED_DEFAULT_CC_PRESET_INIT_MESSAGE } = await import('../../shared/cc-presets.js');
    const { savePresets, getPreset, getPresetInitMessage, invalidateCache } = await import('../../src/daemon/cc-presets.js');

    await savePresets([
      {
        name: 'NoInit',
        env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_MODEL: 'm1' },
      },
      {
        name: 'LegacyDuckDuckGo',
        env: { ANTHROPIC_BASE_URL: 'https://b.test', ANTHROPIC_MODEL: 'm1' },
        initMessage: RETIRED_DEFAULT_CC_PRESET_INIT_MESSAGE,
      },
      {
        name: 'CustomInit',
        env: { ANTHROPIC_BASE_URL: 'https://c.test', ANTHROPIC_MODEL: 'm1' },
        initMessage: 'Use internal docs endpoint first.',
      },
    ]);

    invalidateCache();

    const noInit = await getPreset('NoInit');
    const legacy = await getPreset('LegacyDuckDuckGo');
    const custom = await getPreset('CustomInit');

    expect(noInit?.initMessage).toBeUndefined();
    expect(legacy?.initMessage).toBeUndefined();
    expect(custom?.initMessage).toBe('Use internal docs endpoint first.');

    expect(getPresetInitMessage(noInit!)).toBeUndefined();
    expect(getPresetInitMessage(legacy!)).toBeUndefined();
    expect(getPresetInitMessage({ ...legacy!, initMessage: RETIRED_DEFAULT_CC_PRESET_INIT_MESSAGE })).toBeUndefined();
    expect(getPresetInitMessage(custom!)).toBe('Use internal docs endpoint first.');
  });

  it('appendByokOcuWebSearchGuidance appends shared OCU search guidance once without clobbering custom initMessage', async () => {
    const { appendByokOcuWebSearchGuidance, BYOK_OCU_WEB_SEARCH_GUIDANCE } = await import('../../shared/cc-presets.js');

    expect(appendByokOcuWebSearchGuidance(undefined)).toBe(BYOK_OCU_WEB_SEARCH_GUIDANCE);
    expect(appendByokOcuWebSearchGuidance('   ')).toBe(BYOK_OCU_WEB_SEARCH_GUIDANCE);
    expect(appendByokOcuWebSearchGuidance('Use internal docs endpoint first.')).toBe(
      `Use internal docs endpoint first.\n\n${BYOK_OCU_WEB_SEARCH_GUIDANCE}`,
    );
    expect(appendByokOcuWebSearchGuidance(`Custom line\n\n${BYOK_OCU_WEB_SEARCH_GUIDANCE}`)).toBe(
      `Custom line\n\n${BYOK_OCU_WEB_SEARCH_GUIDANCE}`,
    );
    expect(BYOK_OCU_WEB_SEARCH_GUIDANCE).toContain('https://www.bing.com/search?q=');
    expect(BYOK_OCU_WEB_SEARCH_GUIDANCE).toContain('https://lite.duckduckgo.com/lite/?q=');
    expect(BYOK_OCU_WEB_SEARCH_GUIDANCE).toContain('browser_batch');
    expect(BYOK_OCU_WEB_SEARCH_GUIDANCE).toContain('returnSnapshotAfter: true');
    expect(BYOK_OCU_WEB_SEARCH_GUIDANCE).toContain('about:blank');
    expect(BYOK_OCU_WEB_SEARCH_GUIDANCE).not.toMatch(/google|domestic|international/i);
  });

  it('syncs and clears cached session contextWindow when switching or clearing presets', async () => {
    const { resolvePresetEnv, getSessionContextWindow, syncSessionContextWindow } = await import('../../src/daemon/cc-presets.js');

    await resolvePresetEnv('MiniMax', 'cc-uuid-1');
    expect(getSessionContextWindow('cc-uuid-1')).toBe(200_000);

    syncSessionContextWindow('cc-uuid-1', undefined);
    expect(getSessionContextWindow('cc-uuid-1')).toBeUndefined();
  });

  it('keeps explicit modelOverride authoritative in resolvePresetEnv even when discovered catalog is stale', async () => {
    const { savePresets, resolvePresetEnv, getPresetTransportOverrides } = await import('../../src/daemon/cc-presets.js');
    await savePresets([
      {
        name: 'StaleCatalog',
        env: { ANTHROPIC_BASE_URL: 'https://a.test', ANTHROPIC_MODEL: 'm1' },
        defaultModel: 'm1',
        availableModels: [{ id: 'm1' }],
      },
    ]);

    const env = await resolvePresetEnv('StaleCatalog', undefined, 'm2');
    const overrides = await getPresetTransportOverrides('StaleCatalog', 'm2');
    expect(env.ANTHROPIC_MODEL).toBe('m2');
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('m2');
    expect(overrides.model).toBe('m2');
  });

  it('rejects stale expectedVersion writes via CcPresetConflictError and keeps newer concurrent presets', async () => {
    const {
      savePresetsVersioned,
      loadPresetsWithVersion,
      CcPresetConflictError,
    } = await import('../../src/daemon/cc-presets.js');

    const initial = await loadPresetsWithVersion();
    const afterB = await savePresetsVersioned(
      [...initial.presets, { name: 'PresetB', env: { ANTHROPIC_MODEL: 'b1' } }],
      initial.version,
    );
    expect(afterB.presets.map((p) => p.name)).toContain('PresetB');

    await expect(
      savePresetsVersioned(
        [...initial.presets, { name: 'PresetC', env: { ANTHROPIC_MODEL: 'c1' } }],
        initial.version,
      ),
    ).rejects.toBeInstanceOf(CcPresetConflictError);

    const latest = await loadPresetsWithVersion();
    expect(latest.presets.map((p) => p.name)).toEqual(['minimax', 'PresetB']);
  });

  it('merges refreshPresetModels atomically under saveMutex without overwriting concurrent PresetB saves', async () => {
    const {
      savePresetsVersioned,
      loadPresetsWithVersion,
      refreshPresetModels,
      getPreset,
    } = await import('../../src/daemon/cc-presets.js');

    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    })));

    try {
      const initial = await loadPresetsWithVersion();
      const discoverPromise = refreshPresetModels('MiniMax');

      // Wait for fetch to be initiated so discovery is in flight
      await vi.waitFor(() => expect(resolveFetch).toBeDefined());

      // Concurrently save PresetB while MiniMax model discovery is awaiting network
      const afterB = await savePresetsVersioned(
        [...initial.presets, { name: 'PresetB', env: { ANTHROPIC_MODEL: 'b1' }, defaultModel: 'b1' }],
        initial.version,
      );

      // Complete discovery fetch
      resolveFetch(new Response(JSON.stringify({ data: [{ id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));

      const catalog = await discoverPromise;
      expect(catalog.version).toBeDefined();
      expect(catalog.version).not.toBe(afterB.version);
      expect(catalog.presets?.map((p) => p.name)).toEqual(['minimax', 'PresetB']);

      // Both PresetB and MiniMax's updated catalog persist cleanly on disk
      const disk = await loadPresetsWithVersion();
      expect(disk.version).toBe(catalog.version);
      expect(disk.presets.map((p) => p.name)).toEqual(['minimax', 'PresetB']);
      const minimax = await getPreset('MiniMax');
      expect(minimax?.availableModels?.map((m) => m.id)).toEqual(['MiniMax-M3', 'MiniMax-M2.7']);

      // Immediate follow-up save using returned catalog.version succeeds without conflict
      const afterC = await savePresetsVersioned(
        [...disk.presets, { name: 'PresetC', env: { ANTHROPIC_MODEL: 'c1' }, defaultModel: 'c1' }],
        catalog.version,
      );
      expect(afterC.presets.map((p) => p.name)).toEqual(['minimax', 'PresetB', 'PresetC']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('aborts refreshPresetModels merge if target preset was deleted or its endpoint changed while discovery ran', async () => {
    const {
      savePresetsVersioned,
      loadPresetsWithVersion,
      refreshPresetModels,
      CcPresetDiscoveryStaleError,
    } = await import('../../src/daemon/cc-presets.js');

    let resolveFetch!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    })));

    try {
      // 1) Deleted concurrently -> never resurrect
      const s1 = await loadPresetsWithVersion();
      const discoverDeleted = refreshPresetModels('MiniMax');
      await vi.waitFor(() => expect(resolveFetch).toBeDefined());
      await savePresetsVersioned([
        {
          name: 'Other',
          env: { ANTHROPIC_BASE_URL: 'https://other.test/v1', ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'o1' },
        },
      ], s1.version);
      resolveFetch(new Response(JSON.stringify({ data: [{ id: 'MiniMax-M3' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
      await expect(discoverDeleted).rejects.toBeInstanceOf(CcPresetDiscoveryStaleError);
      expect((await loadPresetsWithVersion()).presets.map((p) => p.name)).toEqual(['Other']);

      // 2) Provider endpoint edited concurrently -> never attach old catalog onto new provider URL
      const s2 = await loadPresetsWithVersion();
      resolveFetch = undefined as any;
      const discoverChanged = refreshPresetModels('Other');
      await vi.waitFor(() => expect(resolveFetch).toBeDefined());
      await savePresetsVersioned([
        {
          name: 'Other',
          env: { ANTHROPIC_BASE_URL: 'https://new-endpoint.example/v1', ANTHROPIC_MODEL: 'new-1' },
        },
      ], s2.version);
      resolveFetch(new Response(JSON.stringify({ data: [{ id: 'stale-old-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
      await expect(discoverChanged).rejects.toBeInstanceOf(CcPresetDiscoveryStaleError);
      const after = await loadPresetsWithVersion();
      expect(after.presets[0].env.ANTHROPIC_BASE_URL).toBe('https://new-endpoint.example/v1');
      expect(after.presets[0].availableModels).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('aborts refreshPresetModels when active credential rotates in a dual-credential preset during deferred discovery', async () => {
    const {
      savePresetsVersioned,
      loadPresetsWithVersion,
      refreshPresetModels,
      CcPresetDiscoveryStaleError,
    } = await import('../../src/daemon/cc-presets.js');

    let resolveFetch!: (res: Response) => void;
    let rejectFetch!: (err: Error) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve, reject) => {
      resolveFetch = resolve;
      rejectFetch = reject;
    })));

    try {
      // Case 1: OpenAI preset with both ANTHROPIC_API_KEY and OPENAI_API_KEY — rotate OPENAI_API_KEY during fetch success
      await savePresetsVersioned([
        {
          name: 'DualOpenAI',
          authType: 'openai',
          env: {
            OPENAI_BASE_URL: 'https://dual.test/v1',
            OPENAI_API_KEY: 'o-old',
            ANTHROPIC_API_KEY: 'a-unchanged',
            OPENAI_MODEL: 'm1',
          },
        },
        {
          name: 'DualAnthropic',
          authType: 'anthropic',
          env: {
            ANTHROPIC_BASE_URL: 'https://anth.test',
            ANTHROPIC_AUTH_TOKEN: 'tok-old',
            OPENAI_API_KEY: 'o-unchanged',
            ANTHROPIC_MODEL: 'c1',
          },
        },
      ]);

      const snap1 = await loadPresetsWithVersion();
      const discoverOpenAi = refreshPresetModels('DualOpenAI');
      await vi.waitFor(() => expect(resolveFetch).toBeDefined());

      // Concurrently rotate OPENAI_API_KEY + add PresetOther while ANTHROPIC_API_KEY stays identical
      await savePresetsVersioned([
        {
          ...snap1.presets[0],
          env: { ...snap1.presets[0].env, OPENAI_API_KEY: 'o-new' },
        },
        snap1.presets[1],
        { name: 'PresetOther', env: { ANTHROPIC_MODEL: 'x1' } },
      ], snap1.version);

      resolveFetch(new Response(JSON.stringify({ data: [{ id: 'stale-old-key-model' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
      await expect(discoverOpenAi).rejects.toBeInstanceOf(CcPresetDiscoveryStaleError);

      const after1 = await loadPresetsWithVersion();
      const dualOai = after1.presets.find((p) => p.name === 'DualOpenAI')!;
      expect(dualOai.env.OPENAI_API_KEY).toBe('o-new');
      expect(dualOai.availableModels).toBeUndefined();
      expect(dualOai.modelDiscoveryError).toBeUndefined();
      expect(after1.presets.map((p) => p.name)).toContain('PresetOther');

      // Case 2: Anthropic preset using ANTHROPIC_AUTH_TOKEN + OPENAI_API_KEY — rotate ANTHROPIC_AUTH_TOKEN during fetch failure
      resolveFetch = undefined as any;
      rejectFetch = undefined as any;
      const discoverAnthropic = refreshPresetModels('DualAnthropic');
      await vi.waitFor(() => expect(rejectFetch).toBeDefined());

      await savePresetsVersioned([
        after1.presets[0],
        {
          ...after1.presets[1],
          env: { ...after1.presets[1].env, ANTHROPIC_AUTH_TOKEN: 'tok-new' },
        },
        after1.presets[2],
      ], after1.version);

      rejectFetch(new Error('old token unauthorized'));
      await expect(discoverAnthropic).rejects.toThrow('Model discovery request failed');

      const after2 = await loadPresetsWithVersion();
      const dualAnth = after2.presets.find((p) => p.name === 'DualAnthropic')!;
      expect(dualAnth.env.ANTHROPIC_AUTH_TOKEN).toBe('tok-new');
      expect(dualAnth.modelDiscoveryError).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe('Hermes preset transport config', () => {
    it('builds Anthropic-compatible Hermes preset transport config without leaking keys into env', async () => {
      const { getHermesPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

      const result = await getHermesPresetTransportConfig('MiniMax');
      expect(result.model).toBe('MiniMax-M2.7');
      expect(result.contextWindow).toBe(200_000);
      expect(result.env).toEqual({
        IMCODES_CC_PRESET: 'minimax',
        HERMES_MODEL: 'MiniMax-M2.7',
        IMCODES_CONTEXT_WINDOW: '200000',
      });
      expect(result.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(result.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
      expect(result.env).not.toHaveProperty('OPENAI_API_KEY');
      expect(result.env).not.toHaveProperty('IMCODES_HERMES_API_KEY');
      expect(result.hermesPreset).toMatchObject({
        presetName: 'minimax',
        authType: 'anthropic',
        baseUrl: 'https://api.minimax.io/anthropic',
        apiKey: 'test-token',
        model: 'MiniMax-M2.7',
        contextWindow: 200_000,
      });
      expect(result.hermesPreset?.presetSlug).toMatch(/^minimax-[a-f0-9]{6}$/);
      expect(result.systemPrompt).toContain('MiniMax-M2.7');
    });

    it('builds OpenAI-compatible Hermes preset transport config and supports deliberate model override', async () => {
      const { savePresets, getHermesPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

      await savePresets([
        {
          name: 'openai-compat',
          authType: 'openai',
          contextWindow: 128_000,
          env: {
            OPENAI_BASE_URL: 'https://api.example.com/v1',
            OPENAI_API_KEY: 'sk-openai-secret',
            OPENAI_MODEL: 'gpt-compat-1',
          },
          defaultModel: 'gpt-compat-1',
          availableModels: [
            { id: 'gpt-compat-1' },
            { id: 'gpt-compat-2' },
          ],
        },
      ]);

      const result = await getHermesPresetTransportConfig('openai-compat', 'gpt-compat-2');
      expect(result.model).toBe('gpt-compat-2');
      expect(result.availableModels).toEqual(['gpt-compat-1', 'gpt-compat-2']);
      expect(result.env).toEqual({
        IMCODES_CC_PRESET: 'openai-compat',
        HERMES_MODEL: 'gpt-compat-2',
        IMCODES_CONTEXT_WINDOW: '128000',
      });
      expect(JSON.stringify(result.env)).not.toContain('sk-openai-secret');
      expect(result.hermesPreset).toMatchObject({
        presetName: 'openai-compat',
        authType: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-openai-secret',
        model: 'gpt-compat-2',
        availableModels: ['gpt-compat-1', 'gpt-compat-2'],
        contextWindow: 128_000,
      });
    });

    it('infers openai authType from legacy OpenAI-only presets lacking explicit authType', async () => {
      const { savePresets, getHermesPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');

      await savePresets([
        {
          name: 'legacy-openai',
          env: {
            OPENAI_BASE_URL: 'https://legacy-openai.example.com/v1',
            OPENAI_API_KEY: 'sk-legacy-openai',
            OPENAI_MODEL: 'gpt-legacy-1',
          },
        },
      ]);

      const result = await getHermesPresetTransportConfig('legacy-openai');
      expect(result.model).toBe('gpt-legacy-1');
      expect(result.hermesPreset).toMatchObject({
        presetName: 'legacy-openai',
        authType: 'openai',
        baseUrl: 'https://legacy-openai.example.com/v1',
        apiKey: 'sk-legacy-openai',
        model: 'gpt-legacy-1',
      });
      expect(JSON.stringify(result.env)).not.toContain('sk-legacy-openai');
    });
  });

  describe('wireApi, custom httpHeaders, and modelCatalogUrl forwarding & sanitization', () => {
    it('persists wireApi, sanitized httpHeaders, and modelCatalogUrl while stripping forbidden/CRLF headers', async () => {
      const { savePresetsVersioned, getPreset, invalidateCache } = await import('../../src/daemon/cc-presets.js');

      const saved = await savePresetsVersioned([
        {
          name: 'responses-relay',
          authType: 'openai',
          wireApi: 'responses',
          modelCatalogUrl: 'https://relay.example.com/catalog/models',
          httpHeaders: {
            'X-Custom-Client': 'imcodes',
            Host: 'spoof.example.com',
            'Content-Length': '123',
            'X-Bad-Value': 'a\r\nb',
            'Bad Header': 'nope',
          },
          env: {
            OPENAI_BASE_URL: 'https://relay.example.com/v1',
            OPENAI_API_KEY: 'sk-relay-secret',
            OPENAI_MODEL: 'gpt-5.4',
          },
        },
      ]);

      expect(saved.presets[0]).toMatchObject({
        name: 'responses-relay',
        authType: 'openai',
        wireApi: 'responses',
        modelCatalogUrl: 'https://relay.example.com/catalog/models',
        httpHeaders: {
          'X-Custom-Client': 'imcodes',
        },
      });
      invalidateCache();
      const loaded = await getPreset('responses-relay');
      expect(loaded?.httpHeaders).toEqual({ 'X-Custom-Client': 'imcodes' });
      expect(loaded?.wireApi).toBe('responses');
      expect(loaded?.modelCatalogUrl).toBe('https://relay.example.com/catalog/models');
    });

    it('rejects wireApi=chat on Codex, forwards Codex fields & Responses protocol, and strips protocol endpoint suffixes without leaking secrets', async () => {
      const {
        CodexUnsupportedPresetProtocolError,
        savePresets,
        resolvePresetEnv,
        getCodexPresetTransportConfig,
        getDshPresetTransportConfig,
        getPiPresetTransportConfig,
        getKimiPresetTransportConfig,
        getHermesPresetTransportConfig,
      } = await import('../../src/daemon/cc-presets.js');

      await savePresets([
        {
          name: 'codex-chat-relay',
          authType: 'openai',
          wireApi: 'chat',
          modelCatalogUrl: 'https://chat.example.com/catalog/models',
          httpHeaders: { 'X-Relay-Header': 'secret-hdr-val' },
          env: {
            OPENAI_BASE_URL: 'https://chat.example.com/v1/chat/completions',
            OPENAI_API_KEY: 'sk-chat-secret',
            OPENAI_MODEL: 'gpt-chat-1',
          },
        },
        {
          name: 'codex-responses-relay',
          authType: 'openai',
          wireApi: 'responses',
          reviewModel: 'gpt-5.4-mini',
          disableResponseStorage: true,
          requiresOpenaiAuth: true,
          httpHeaders: { 'X-Resp-Header': 'resp-val' },
          env: {
            OPENAI_BASE_URL: 'https://resp.example.com/v1/responses',
            OPENAI_API_KEY: 'sk-resp-secret',
            OPENAI_MODEL: 'gpt-5.4',
          },
        },
      ]);

      await expect(getCodexPresetTransportConfig('codex-chat-relay')).rejects.toThrow(CodexUnsupportedPresetProtocolError);

      const chatEnv = await resolvePresetEnv('codex-chat-relay');
      expect(chatEnv.OPENAI_BASE_URL).toBe('https://chat.example.com/v1');
      const dshChat = await getDshPresetTransportConfig('codex-chat-relay');
      expect(dshChat.llm?.baseUrl).toBe('https://chat.example.com/v1');
      expect(dshChat.llm?.wireApi).toBe('chat');
      const kimiChat = await getKimiPresetTransportConfig('codex-chat-relay');
      expect(kimiChat.kimiLlm?.baseUrl).toBe('https://chat.example.com/v1');
      const hermesChat = await getHermesPresetTransportConfig('codex-chat-relay');
      expect(hermesChat.hermesPreset?.baseUrl).toBe('https://chat.example.com/v1');

      const respCodex = await getCodexPresetTransportConfig('codex-responses-relay');
      expect(respCodex.codexModelProvider).toEqual({
        providerId: 'codex-responses-relay',
        baseUrl: 'https://resp.example.com/v1',
        apiKey: 'sk-resp-secret',
        wireApi: 'responses',
        httpHeaders: { 'X-Resp-Header': 'resp-val' },
        models: ['gpt-5.4'],
        reviewModel: 'gpt-5.4-mini',
        disableResponseStorage: true,
        requiresOpenaiAuth: true,
      });
      expect(respCodex.systemPrompt).not.toContain('resp-val');
      expect(respCodex.systemPrompt).not.toContain('sk-resp-secret');

      const dshResp = await getDshPresetTransportConfig('codex-responses-relay');
      expect(dshResp.llm?.wireApi).toBe('responses');
      expect(dshResp.llm?.baseUrl).toBe('https://resp.example.com/v1');
      const piResp = await getPiPresetTransportConfig('codex-responses-relay');
      expect(piResp.piLlm?.wireApi).toBe('responses');
    });

    it('supports header-only auth & modelCatalogUrl discovery and sanitizes upstream statusText / fetch errors', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: [{ id: 'header-only-model' }] }),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 502,
          statusText: 'Bad Gateway sk-upstream-leak https://internal.secret/v1',
        })
        .mockRejectedValueOnce(new TypeError('fetch failed: Bearer sk-network-leak https://secret.gateway'));
      vi.stubGlobal('fetch', fetchMock);

      const { savePresets, discoverPresetModels, refreshPresetModels, getPreset } = await import('../../src/daemon/cc-presets.js');
      await savePresets([
        {
          name: 'header-only-catalog',
          authType: 'openai',
          wireApi: 'responses',
          modelCatalogUrl: 'https://catalog.example.com/models',
          httpHeaders: { 'x-api-key': 'hdr-secret-key' },
          env: {},
        },
      ]);

      const preset = await getPreset('header-only-catalog');
      const discovered = await discoverPresetModels(preset!);
      expect(discovered.availableModels).toEqual([{ id: 'header-only-model' }]);

      await expect(refreshPresetModels('header-only-catalog')).rejects.toThrow('HTTP 502 Bad Gateway');
      const afterHttpErr = await getPreset('header-only-catalog');
      expect(afterHttpErr?.modelDiscoveryError).toBe('HTTP 502 Bad Gateway');
      expect(afterHttpErr?.modelDiscoveryError).not.toContain('sk-upstream-leak');

      await expect(refreshPresetModels('header-only-catalog')).rejects.toThrow('Model discovery request failed');
      const afterNetErr = await getPreset('header-only-catalog');
      expect(afterNetErr?.modelDiscoveryError).toBe('Model discovery request failed');
      expect(afterNetErr?.modelDiscoveryError).not.toContain('sk-network-leak');
    });

    it('preserves query parameters in URL.pathname during endpoint suffix stripping, Codex URL normalization, and model discovery', async () => {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: [{ id: 'chat-query-model' }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: [{ id: 'ant-query-model' }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: [{ id: 'catalog-query-model' }] }),
        });
      vi.stubGlobal('fetch', fetchMock);

      const { parseProviderConfigImport } = await import('../../shared/provider-config-import.js');
      const { savePresets, discoverPresetModels, getCodexPresetTransportConfig, getPreset } = await import('../../src/daemon/cc-presets.js');

      const importedChat = parseProviderConfigImport(`
[model_providers.proxy_chat]
base_url = "https://example.com/proxy/v1/chat/completions?api-version=demo"
wire_api = "chat"
experimental_bearer_token = "sk-proxy-chat"
`);
      expect(importedChat.baseUrl).toBe('https://example.com/proxy/v1?api-version=demo');

      const importedAnt = parseProviderConfigImport(`
[model_providers.proxy_ant]
base_url = "https://example.com/anthropic/v1/messages?api-version=demo"
wire_api = "anthropic"
api_key = "sk-proxy-ant"
`);
      expect(importedAnt.baseUrl).toBe('https://example.com/anthropic?api-version=demo');

      await savePresets([
        {
          name: 'query-chat',
          authType: 'openai',
          wireApi: 'chat',
          env: {
            OPENAI_BASE_URL: importedChat.baseUrl,
            OPENAI_API_KEY: importedChat.apiKey,
          },
        },
        {
          name: 'query-ant',
          authType: 'anthropic',
          env: {
            ANTHROPIC_BASE_URL: importedAnt.baseUrl,
            ANTHROPIC_API_KEY: importedAnt.apiKey,
          },
        },
        {
          name: 'query-codex-resp',
          authType: 'openai',
          wireApi: 'responses',
          env: {
            OPENAI_BASE_URL: 'https://example.com/proxy/responses?api-version=demo',
            OPENAI_API_KEY: 'sk-codex-q',
          },
        },
        {
          name: 'query-with-catalog',
          authType: 'openai',
          wireApi: 'responses',
          modelCatalogUrl: 'https://catalog.example.com/custom/models?api-version=2025',
          env: {
            OPENAI_BASE_URL: 'https://example.com/proxy/v1/responses?api-version=demo',
            OPENAI_API_KEY: 'sk-cat-q',
          },
        },
      ]);

      const chatDisc = await discoverPresetModels((await getPreset('query-chat'))!);
      expect(chatDisc.endpoint).toBe('https://example.com/proxy/v1/models?api-version=demo');
      const reqUrl1 = new URL(String(fetchMock.mock.calls[0][0]));
      expect(reqUrl1.pathname).toBe('/proxy/v1/models');
      expect(reqUrl1.search).toBe('?api-version=demo');

      const antDisc = await discoverPresetModels((await getPreset('query-ant'))!);
      expect(antDisc.endpoint).toBe('https://example.com/anthropic/v1/models?api-version=demo');
      const reqUrl2 = new URL(String(fetchMock.mock.calls[1][0]));
      expect(reqUrl2.pathname).toBe('/anthropic/v1/models');
      expect(reqUrl2.searchParams.get('api-version')).toBe('demo');
      expect(reqUrl2.searchParams.get('limit')).toBe('1000');

      const catDisc = await discoverPresetModels((await getPreset('query-with-catalog'))!);
      expect(catDisc.endpoint).toBe('https://catalog.example.com/custom/models?api-version=2025');

      const codexCfg = await getCodexPresetTransportConfig('query-codex-resp');
      expect(codexCfg.codexModelProvider?.baseUrl).toBe('https://example.com/proxy/v1?api-version=demo');
    });

    it('preserves the final slash in a provider URL query value across import, normalization, and discovery', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [{ id: 'resource-slash-model' }] }),
      });
      vi.stubGlobal('fetch', fetchMock);

      const { parseProviderConfigImport } = await import('../../shared/provider-config-import.js');
      const { normalizeCcPresetBaseUrlForProtocol } = await import('../../shared/cc-presets.js');
      const { savePresets, discoverPresetModels, getCodexPresetTransportConfig, getPreset } = await import('../../src/daemon/cc-presets.js');

      const imported = parseProviderConfigImport(`
[model_providers.query_slash]
base_url = "https://example.com/proxy/v1/chat/completions?api-version=demo&resource=https://resource.example.com/"
wire_api = "chat"
experimental_bearer_token = "sk-slash-1"
`);
      expect(imported.baseUrl).toBe('https://example.com/proxy/v1?api-version=demo&resource=https://resource.example.com/');
      expect(
        normalizeCcPresetBaseUrlForProtocol(
          'https://example.com/proxy/v1/?api-version=demo&resource=https://resource.example.com/',
          'openai_compatible',
        ),
      ).toBe('https://example.com/proxy/v1?api-version=demo&resource=https://resource.example.com/');

      await savePresets([
        {
          name: 'query-slash-chat',
          authType: 'openai',
          wireApi: 'chat',
          env: {
            OPENAI_BASE_URL: imported.baseUrl,
            OPENAI_API_KEY: imported.apiKey,
          },
        },
        {
          name: 'query-slash-codex',
          authType: 'openai',
          wireApi: 'responses',
          env: {
            OPENAI_BASE_URL: 'https://example.com/proxy/responses?resource=https://resource.example.com/',
            OPENAI_API_KEY: 'sk-slash-2',
          },
        },
      ]);

      const discovered = await discoverPresetModels((await getPreset('query-slash-chat'))!);
      expect(discovered.endpoint).toBe('https://example.com/proxy/v1/models?api-version=demo&resource=https://resource.example.com/');
      expect(String(fetchMock.mock.calls[0][0])).toBe('https://example.com/proxy/v1/models?api-version=demo&resource=https://resource.example.com/');

      const codexCfg = await getCodexPresetTransportConfig('query-slash-codex');
      expect(codexCfg.codexModelProvider?.baseUrl).toBe('https://example.com/proxy/v1?resource=https://resource.example.com/');
    });

    it('prioritizes modelCatalogUrl and attaches custom httpHeaders during discoverPresetModels without clobbering Authorization', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [{ id: 'gpt-5.4' }],
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      const { savePresets, discoverPresetModels, getPreset } = await import('../../src/daemon/cc-presets.js');
      await savePresets([
        {
          name: 'catalog-relay',
          authType: 'openai',
          wireApi: 'responses',
          modelCatalogUrl: 'https://catalog.example.com/custom-models',
          httpHeaders: {
            'X-Relay-Tag': 'alpha',
            Authorization: 'Bearer stale-should-not-overwrite',
          },
          env: {
            OPENAI_BASE_URL: 'https://api.example.com/v1',
            OPENAI_API_KEY: 'sk-authoritative-key',
          },
        },
      ]);

      const preset = await getPreset('catalog-relay');
      const discovered = await discoverPresetModels(preset!);
      expect(discovered.endpoint).toBe('https://catalog.example.com/custom-models');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(String(fetchMock.mock.calls[0][0])).toBe('https://catalog.example.com/custom-models');
      expect(fetchMock.mock.calls[0][1]).toMatchObject({
        headers: {
          'X-Relay-Tag': 'alpha',
          Authorization: 'Bearer sk-authoritative-key',
          accept: 'application/json',
        },
      });
    });

    it('forwards contextWindow, merged models, and validated codexToolMode in codexModelProvider', async () => {
      const { savePresets, getPreset, getCodexPresetTransportConfig } = await import('../../src/daemon/cc-presets.js');
      await savePresets([
        {
          name: 'sc117-qwen',
          authType: 'openai',
          wireApi: 'responses',
          contextWindow: 458_000,
          defaultModel: 'sc117-qwen4-27b',
          availableModels: [{ id: 'sc117-qwen4-27b' }, { id: 'qwen3.8-27b' }],
          codexToolMode: 'direct',
          codexSupportsSearchTool: true,
          env: {
            OPENAI_BASE_URL: 'https://sc117.example.com/v1',
            OPENAI_API_KEY: 'sk-sc117',
          },
        },
        {
          name: 'invalid-tool-mode',
          authType: 'openai',
          wireApi: 'responses',
          contextWindow: 300_000,
          codexToolMode: 'bogus_mode' as any,
          codexSupportsSearchTool: 'true' as any,
          env: {
            OPENAI_BASE_URL: 'https://invalid.example.com/v1',
            OPENAI_API_KEY: 'sk-invalid',
            OPENAI_MODEL: 'custom-model-1',
          },
        },
        {
          name: 'legacy-no-search-flag',
          authType: 'openai',
          wireApi: 'responses',
          contextWindow: 300_000,
          env: {
            OPENAI_BASE_URL: 'https://legacy.example.com/v1',
            OPENAI_API_KEY: 'sk-legacy',
            OPENAI_MODEL: 'legacy-model',
          },
        },
      ]);

      const valid = await getCodexPresetTransportConfig('sc117-qwen');
      expect(valid.codexModelProvider).toMatchObject({
        providerId: 'sc117-qwen',
        contextWindow: 458_000,
        models: ['sc117-qwen4-27b', 'qwen3.8-27b'],
        codexToolMode: 'direct',
        codexSupportsSearchTool: true,
      });

      const invalidPreset = await getPreset('invalid-tool-mode');
      expect(invalidPreset?.codexToolMode).toBeUndefined();
      expect(invalidPreset?.codexSupportsSearchTool).toBeUndefined();
      const invalidCfg = await getCodexPresetTransportConfig('invalid-tool-mode');
      expect(invalidCfg.codexModelProvider?.codexToolMode).toBeUndefined();
      expect(invalidCfg.codexModelProvider?.codexSupportsSearchTool).toBeUndefined();
      expect(invalidCfg.codexModelProvider?.contextWindow).toBe(300_000);
      expect(invalidCfg.codexModelProvider?.models).toEqual(['custom-model-1']);

      const legacyPreset = await getPreset('legacy-no-search-flag');
      expect(legacyPreset?.codexSupportsSearchTool).toBeUndefined();
      const legacyCfg = await getCodexPresetTransportConfig('legacy-no-search-flag');
      expect(legacyCfg.codexModelProvider?.codexSupportsSearchTool).toBeUndefined();
      expect(legacyCfg.systemPrompt).toContain('https://legacy.example.com/v1');
      expect(legacyCfg.systemPrompt).not.toContain('127.0.0.1');
    });

    it('writes distinct content-hashed model_catalog_json files into daemon home regardless of child/preset IMCODES_HOME and fills 258400 default when omitted', async () => {
      const { existsSync, readFileSync, rmSync } = await import('node:fs');
      const {
        buildCodexPresetCatalogDocument,
        ensureCodexPresetCatalogFileSync,
        shouldGenerateCodexPresetCatalog,
      } = await import('../../src/daemon/codex-preset-catalog.js');
      const { normalizeCodexProviderId } = await import('../../shared/cc-presets.js');

      expect(normalizeCodexProviderId('a.b')).toBe(normalizeCodexProviderId('a_b'));

      const pathA = ensureCodexPresetCatalogFileSync({
        models: ['model-a'],
        contextWindow: 458_000,
      });
      const pathB = ensureCodexPresetCatalogFileSync({
        models: ['model-b'],
        codexToolMode: 'code_mode_only',
      });

      expect(pathA).toBeTruthy();
      expect(pathB).toBeTruthy();
      expect(pathA).not.toBe(pathB);
      expect(pathA).toContain(join(state.home, '.imcodes', 'codex-preset-catalogs'));

      const docA = JSON.parse(readFileSync(pathA!, 'utf8'));
      const docB = JSON.parse(readFileSync(pathB!, 'utf8'));
      expect(docA.models[0]).toMatchObject({
        slug: 'model-a',
        context_window: 458_000,
        effective_context_window_percent: 100,
        auto_compact_token_limit: 412_200,
        tool_mode: 'direct',
        supports_search_tool: false,
        shell_type: 'unified_exec',
        apply_patch_tool_type: 'freeform',
        web_search_tool_type: 'text_and_image',
        supports_image_detail_original: true,
        include_skills_usage_instructions: false,
        include_plugin_usage_instructions: false,
        include_apps_usage_instructions: false,
        support_verbosity: true,
        default_verbosity: 'low',
        base_instructions: '',
      });
      expect(docA.models[0]).not.toHaveProperty('use_responses_lite');
      expect(docB.models[0]).toMatchObject({
        slug: 'model-b',
        context_window: 258_400,
        effective_context_window_percent: 100,
        auto_compact_token_limit: 232_560,
        tool_mode: 'code_mode_only',
        supports_search_tool: false,
      });

      const pathOptIn = ensureCodexPresetCatalogFileSync({
        models: ['model-a'],
        contextWindow: 458_000,
        codexSupportsSearchTool: true,
      });
      expect(pathOptIn).toBeTruthy();
      expect(pathOptIn).not.toBe(pathA);
      expect(JSON.parse(readFileSync(pathOptIn!, 'utf8')).models[0]).toMatchObject({
        slug: 'model-a',
        tool_mode: 'direct',
        supports_search_tool: true,
      });

      const pathCodeModeBlocked = ensureCodexPresetCatalogFileSync({
        models: ['model-b'],
        codexToolMode: 'code_mode_only',
        codexSupportsSearchTool: true,
      });
      expect(pathCodeModeBlocked).toBeTruthy();
      expect(JSON.parse(readFileSync(pathCodeModeBlocked!, 'utf8')).models[0]).toMatchObject({
        slug: 'model-b',
        tool_mode: 'code_mode_only',
        supports_search_tool: false,
      });

      expect(ensureCodexPresetCatalogFileSync({ models: [], contextWindow: 458_000 })).toBeUndefined();
      expect(shouldGenerateCodexPresetCatalog({ models: ['gpt-6-luna'] })).toBe(false);
      expect(shouldGenerateCodexPresetCatalog({ models: ['gpt-6-luna'], codexToolMode: 'direct' })).toBe(true);
      expect(shouldGenerateCodexPresetCatalog({ models: ['gpt-6-luna'], codexSupportsSearchTool: false })).toBe(true);
      expect(shouldGenerateCodexPresetCatalog({ models: ['gpt-6-luna'], codexSupportsSearchTool: true })).toBe(true);
      expect(shouldGenerateCodexPresetCatalog({ models: ['gpt-6-luna'], codexSupportsSearchTool: 'true' as any })).toBe(false);
      expect(shouldGenerateCodexPresetCatalog({ models: ['gpt-6-luna'], codexToolMode: 'bogus' as any })).toBe(false);
      const invalidFlagCatalogPath = ensureCodexPresetCatalogFileSync({
        models: ['model-a'],
        codexToolMode: 'bogus' as any,
        codexSupportsSearchTool: 'true' as any,
      });
      expect(invalidFlagCatalogPath).toBeTruthy();
      expect(JSON.parse(readFileSync(invalidFlagCatalogPath!, 'utf8')).models[0]).toMatchObject({
        slug: 'model-a',
        tool_mode: 'direct',
        supports_search_tool: false,
      });

      const defaultSearchDoc = buildCodexPresetCatalogDocument({
        models: ['model-a'],
        defaultSupportsSearchTool: true,
      });
      expect(defaultSearchDoc?.models[0]).toMatchObject({
        slug: 'model-a',
        tool_mode: 'direct',
        supports_search_tool: true,
      });

      const explicitFalseDoc = buildCodexPresetCatalogDocument({
        models: ['model-a'],
        codexSupportsSearchTool: false,
        defaultSupportsSearchTool: true,
      });
      expect(explicitFalseDoc?.models[0]).toMatchObject({
        slug: 'model-a',
        tool_mode: 'direct',
        supports_search_tool: false,
      });

      const codeModeBlockedDefaultDoc = buildCodexPresetCatalogDocument({
        models: ['model-a'],
        codexToolMode: 'code_mode_only',
        defaultSupportsSearchTool: true,
      });
      expect(codeModeBlockedDefaultDoc?.models[0]).toMatchObject({
        slug: 'model-a',
        tool_mode: 'code_mode_only',
        supports_search_tool: false,
      });

      const pathDefaultSearch = ensureCodexPresetCatalogFileSync({
        models: ['model-a'],
        contextWindow: 458_000,
        defaultSupportsSearchTool: true,
      });
      expect(pathDefaultSearch).toBeTruthy();
      expect(pathDefaultSearch).not.toBe(pathA);
      expect(JSON.parse(readFileSync(pathDefaultSearch!, 'utf8')).models[0]).toMatchObject({
        slug: 'model-a',
        tool_mode: 'direct',
        supports_search_tool: true,
      });
      expect(shouldGenerateCodexPresetCatalog({ models: ['sc117-qwen4-27b'] })).toBe(true);
      // Custom Codex-prefixed slugs without contextWindow/codexToolMode must NOT be misclassified as built-in models
      expect(shouldGenerateCodexPresetCatalog({ models: ['codex-team-model'] })).toBe(true);
      expect(shouldGenerateCodexPresetCatalog({ models: ['codex-team-model', 'codex-team-model-v2'] })).toBe(true);
      expect(shouldGenerateCodexPresetCatalog({ models: ['codex_custom_v1'] })).toBe(true);
      expect(shouldGenerateCodexPresetCatalog({ models: ['gpt-4o-custom'] })).toBe(true);
      expect(shouldGenerateCodexPresetCatalog({ models: ['o1-custom'] })).toBe(true);

      // Cached models_cache.json / discovered builtInModels still qualify genuine built-in models for native catalog
      const codexCacheDir = await mkdtemp(join(tmpdir(), 'imcodes-codex-cache-'));
      try {
        await writeFile(
          join(codexCacheDir, 'models_cache.json'),
          JSON.stringify({ models: [{ slug: 'gpt-6.4-preview' }] }),
          'utf8',
        );
        expect(shouldGenerateCodexPresetCatalog({
          models: ['gpt-6.4-preview'],
          env: { CODEX_HOME: codexCacheDir },
        })).toBe(false);
        expect(shouldGenerateCodexPresetCatalog({
          models: ['codex-team-model'],
          env: { CODEX_HOME: codexCacheDir },
        })).toBe(true);
        expect(shouldGenerateCodexPresetCatalog({
          models: ['gpt-6.5-live'],
          builtInModels: ['gpt-6.5-live'],
        })).toBe(false);
      } finally {
        rmSync(codexCacheDir, { recursive: true, force: true });
      }

      const rogueDir = await mkdtemp(join(tmpdir(), 'imcodes-rogue-home-'));
      try {
        const daemonHome = join(state.home, '.imcodes');
        vi.stubEnv('IMCODES_HOME', daemonHome);
        const pathInsideDaemon = ensureCodexPresetCatalogFileSync({
          models: ['rogue-test-model'],
          contextWindow: 458_000,
        });
        expect(pathInsideDaemon).toContain(join(daemonHome, 'codex-preset-catalogs'));
        expect(existsSync(join(rogueDir, 'codex-preset-catalogs'))).toBe(false);
      } finally {
        rmSync(rogueDir, { recursive: true, force: true });
      }
    });
  });

  describe('getOpencodePresetTransportConfig', () => {
    it('maps anthropic presets to @ai-sdk/anthropic with /v1 baseURL normalization, env-only key ref, and complete limit', async () => {
      const { savePresets, getOpencodePresetTransportConfig } = await import('../../src/daemon/cc-presets.js');
      const { OPENCODE_PRESET_KEY_ENV_PREFIX, OPENCODE_PRESET_PROVIDER_PREFIX } = await import('../../shared/cc-presets.js');

      const fakeSecret = 'sk-opencode-anth-secret-12345';
      await savePresets([
        {
          name: 'qwen3.8-27b',
          authType: 'anthropic',
          env: {
            ANTHROPIC_BASE_URL: 'http://10.5.0.1:18099',
            ANTHROPIC_AUTH_TOKEN: fakeSecret,
            ANTHROPIC_MODEL: 'sc117-qwen4-35b-a3b-abliterated-ud-q4_k_xl',
          },
          defaultModel: 'sc117-qwen4-35b-a3b-abliterated-ud-q4_k_xl',
          contextWindow: 458000,
        },
      ]);

      const cfg = await getOpencodePresetTransportConfig('qwen3.8-27b');
      expect(cfg.opencodePreset.protocol).toBe('anthropic');
      expect(cfg.opencodePreset.npmPackage).toBe('@ai-sdk/anthropic');
      expect(cfg.opencodePreset.baseUrl).toBe('http://10.5.0.1:18099/v1');
      expect(cfg.opencodePreset.providerId.startsWith(OPENCODE_PRESET_PROVIDER_PREFIX)).toBe(true);
      expect(cfg.opencodePreset.apiKeyEnvVar?.startsWith(OPENCODE_PRESET_KEY_ENV_PREFIX)).toBe(true);
      expect(cfg.env).toEqual({ [cfg.opencodePreset.apiKeyEnvVar!]: fakeSecret });
      expect(cfg.model).toBe(`${cfg.opencodePreset.providerId}/sc117-qwen4-35b-a3b-abliterated-ud-q4_k_xl`);

      // JSON config uses {env:...} indirection and never contains raw secret
      const configJson = JSON.stringify(cfg.opencodePreset.providerConfig);
      expect(configJson).not.toContain(fakeSecret);
      expect(cfg.opencodePreset.providerConfig[cfg.opencodePreset.providerId]).toMatchObject({
        npm: '@ai-sdk/anthropic',
        name: 'qwen3.8-27b',
        options: {
          baseURL: 'http://10.5.0.1:18099/v1',
          apiKey: `{env:${cfg.opencodePreset.apiKeyEnvVar}}`,
        },
        models: {
          'sc117-qwen4-35b-a3b-abliterated-ud-q4_k_xl': {
            name: 'sc117-qwen4-35b-a3b-abliterated-ud-q4_k_xl',
            limit: {
              context: 458000,
              output: 32000,
            },
          },
        },
      });
    });

    it('maps openai_compatible and openai_responses presets, preserves headers and keyless mode, and avoids double prefixing', async () => {
      const { savePresets, getOpencodePresetTransportConfig } = await import('../../src/daemon/cc-presets.js');
      const { normalizeOpencodeBaseUrl } = await import('../../shared/cc-presets.js');

      expect(normalizeOpencodeBaseUrl('https://api.example.com/anthropic/v1/', 'anthropic')).toBe('https://api.example.com/anthropic/v1');
      expect(normalizeOpencodeBaseUrl('https://api.example.com/v2', 'openai_compatible')).toBe('https://api.example.com/v2');
      expect(normalizeOpencodeBaseUrl('http://10.5.0.1:18099/', 'openai_responses')).toBe('http://10.5.0.1:18099/v1');

      await savePresets([
        {
          name: 'OpenAI Chat',
          authType: 'openai',
          wireApi: 'chat',
          env: {
            OPENAI_BASE_URL: 'http://10.5.0.1:18099/v1',
            OPENAI_MODEL: 'model-chat',
          },
          httpHeaders: {
            'X-Custom-Tenant': 'tenant-a',
          },
          availableModels: [{ id: 'model-chat' }, { id: 'model-alt' }],
          defaultModel: 'model-chat',
        },
        {
          name: 'OpenAI Resp',
          authType: 'openai',
          wireApi: 'responses',
          env: {
            OPENAI_BASE_URL: 'https://resp.example.com',
            OPENAI_API_KEY: 'sk-resp-secret',
            OPENAI_MODEL: 'gpt-resp',
          },
          defaultModel: 'gpt-resp',
          contextWindow: 16384,
        },
      ]);

      // Keyless openai_compatible preset
      const chatCfg = await getOpencodePresetTransportConfig('OpenAI Chat');
      expect(chatCfg.opencodePreset.protocol).toBe('openai_compatible');
      expect(chatCfg.opencodePreset.npmPackage).toBe('@ai-sdk/openai-compatible');
      expect(chatCfg.opencodePreset.apiKeyEnvVar).toBeUndefined();
      expect(chatCfg.env).toEqual({});
      const chatEntry = chatCfg.opencodePreset.providerConfig[chatCfg.opencodePreset.providerId]!;
      expect(chatEntry.options.apiKey).toBeUndefined();
      expect(chatEntry.options.headers).toEqual({ 'X-Custom-Tenant': 'tenant-a' });
      expect(chatEntry.models['model-chat']?.limit).toBeUndefined();

      // Canonical model id passed back in does not double prefix providerId
      const switched = await getOpencodePresetTransportConfig('OpenAI Chat', `${chatCfg.opencodePreset.providerId}/model-alt`);
      expect(switched.model).toBe(`${chatCfg.opencodePreset.providerId}/model-alt`);
      expect(switched.opencodePreset.hostIdentityKey).toBe(chatCfg.opencodePreset.hostIdentityKey);

      // openai_responses with smaller contextWindow clamps limit.output cleanly (< context)
      const respCfg = await getOpencodePresetTransportConfig('OpenAI Resp');
      expect(respCfg.opencodePreset.protocol).toBe('openai_responses');
      expect(respCfg.opencodePreset.npmPackage).toBe('@ai-sdk/openai');
      expect(respCfg.opencodePreset.baseUrl).toBe('https://resp.example.com/v1');
      expect(respCfg.opencodePreset.providerConfig[respCfg.opencodePreset.providerId]?.models['gpt-resp']?.limit).toEqual({
        context: 16384,
        output: 16384,
      });
      expect(respCfg.opencodePreset.hostIdentityKey).not.toBe(chatCfg.opencodePreset.hostIdentityKey);
    });

    it('fails closed on missing preset, invalid URL, or missing model, and strips invalid headers', async () => {
      const { savePresets, getOpencodePresetTransportConfig, OpencodePresetConfigError } = await import('../../src/daemon/cc-presets.js');
      const { OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE } = await import('../../shared/cc-presets.js');

      await savePresets([
        {
          name: 'bad-url',
          authType: 'openai',
          env: {
            OPENAI_BASE_URL: 'ftp://invalid.example.com/v1',
            OPENAI_API_KEY: 'sk-bad',
            OPENAI_MODEL: 'm1',
          },
        },
        {
          name: 'no-url',
          authType: 'anthropic',
          env: {
            ANTHROPIC_API_KEY: 'sk-nourl',
            ANTHROPIC_MODEL: 'm1',
          },
        },
        {
          name: 'no-model',
          authType: 'anthropic',
          env: {
            ANTHROPIC_BASE_URL: 'https://api.example.com/v1',
            ANTHROPIC_API_KEY: 'sk-nomodel',
          },
        },
        {
          name: 'bad-header',
          authType: 'openai',
          env: {
            OPENAI_BASE_URL: 'https://api.example.com/v1',
            OPENAI_API_KEY: 'sk-badhdr',
            OPENAI_MODEL: 'm1',
          },
          httpHeaders: {
            'Bad Header Name': 'ok',
            'X-Safe-Header': 'good',
          },
        },
      ]);

      await expect(getOpencodePresetTransportConfig('nonexistent')).rejects.toBeInstanceOf(OpencodePresetConfigError);

      await expect(getOpencodePresetTransportConfig('bad-url')).rejects.toMatchObject({
        code: OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE,
      });

      await expect(getOpencodePresetTransportConfig('no-url')).rejects.toMatchObject({
        code: OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE,
      });

      await expect(getOpencodePresetTransportConfig('no-model')).rejects.toMatchObject({
        code: OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE,
      });

      // Invalid header names are sanitized away rather than injected into config
      const cleaned = await getOpencodePresetTransportConfig('bad-header');
      expect(cleaned.opencodePreset.providerConfig[cleaned.opencodePreset.providerId]?.options.headers).toEqual({
        'X-Safe-Header': 'good',
      });
    });

    it('keeps credential httpHeaders values out of providerConfig JSON via env indirection even without primary apiKey', async () => {
      const { savePresets, getOpencodePresetTransportConfig } = await import('../../src/daemon/cc-presets.js');
      const { OPENCODE_PRESET_KEY_ENV_PREFIX } = await import('../../shared/cc-presets.js');

      const hdrToken = 'sk-header-only-token-9988';
      const hdrApiKey = 'sk-x-api-key-7766';
      const hdrCustomSecret = 'tok-custom-5544';
      await savePresets([
        {
          name: 'HeaderAuthOnly',
          authType: 'openai',
          wireApi: 'chat',
          env: {
            OPENAI_BASE_URL: 'https://hdr-only.example.com/v1',
            OPENAI_MODEL: 'hdr-model',
          },
          httpHeaders: {
            Authorization: `Bearer ${hdrToken}`,
            'X-API-Key': hdrApiKey,
            'X-Custom-Token': hdrCustomSecret,
            'X-Custom-Tenant': 'tenant-visible',
          },
          defaultModel: 'hdr-model',
        },
      ]);

      const cfg = await getOpencodePresetTransportConfig('HeaderAuthOnly');
      const json = JSON.stringify(cfg.opencodePreset.providerConfig);
      expect(json).not.toContain(hdrToken);
      expect(json).not.toContain(hdrApiKey);
      expect(json).not.toContain(hdrCustomSecret);
      expect(json).toContain('tenant-visible');

      const headers = cfg.opencodePreset.providerConfig[cfg.opencodePreset.providerId]?.options.headers ?? {};
      expect(headers['X-Custom-Tenant']).toBe('tenant-visible');
      expect(headers['Authorization']).toMatch(new RegExp(`^\\{env:${OPENCODE_PRESET_KEY_ENV_PREFIX}.+\\}$`));
      expect(headers['X-API-Key']).toMatch(new RegExp(`^\\{env:${OPENCODE_PRESET_KEY_ENV_PREFIX}.+\\}$`));
      expect(headers['X-Custom-Token']).toMatch(new RegExp(`^\\{env:${OPENCODE_PRESET_KEY_ENV_PREFIX}.+\\}$`));

      const authVar = headers['Authorization']!.slice(5, -1);
      const apiKeyVar = headers['X-API-Key']!.slice(5, -1);
      const customVar = headers['X-Custom-Token']!.slice(5, -1);
      expect(cfg.env[authVar]).toBe(`Bearer ${hdrToken}`);
      expect(cfg.env[apiKeyVar]).toBe(hdrApiKey);
      expect(cfg.env[customVar]).toBe(hdrCustomSecret);

      // Rotating a sensitive header updates hostIdentityKey
      await savePresets([
        {
          name: 'HeaderAuthOnly',
          authType: 'openai',
          wireApi: 'chat',
          env: {
            OPENAI_BASE_URL: 'https://hdr-only.example.com/v1',
            OPENAI_MODEL: 'hdr-model',
          },
          httpHeaders: {
            Authorization: `Bearer ${hdrToken}-rotated`,
            'X-API-Key': hdrApiKey,
            'X-Custom-Token': hdrCustomSecret,
            'X-Custom-Tenant': 'tenant-visible',
          },
          defaultModel: 'hdr-model',
        },
      ]);
      const rotated = await getOpencodePresetTransportConfig('HeaderAuthOnly');
      expect(rotated.opencodePreset.hostIdentityKey).not.toBe(cfg.opencodePreset.hostIdentityKey);
    });
  });
});
