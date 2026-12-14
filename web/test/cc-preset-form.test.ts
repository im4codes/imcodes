import { describe, expect, it } from 'vitest';
import { createCcPresetDraftFromPreset } from '../src/components/cc-preset-form.js';

describe('CC preset form', () => {
  it('shows the migrated 1M window for legacy MiniMax-M3 presets', () => {
    const draft = createCcPresetDraftFromPreset({
      name: 'minimax',
      env: { ANTHROPIC_MODEL: 'MiniMax-M3' },
      defaultModel: 'MiniMax-M3',
      contextWindow: 200_000,
    });

    expect(draft.contextWindow).toBe('1000000');
  });

  it('does not rewrite another model\'s explicit 200K window', () => {
    const draft = createCcPresetDraftFromPreset({
      name: 'custom',
      env: { ANTHROPIC_MODEL: 'custom-model' },
      contextWindow: 200_000,
    });

    expect(draft.contextWindow).toBe('200000');
  });

  it('populates OpenAI draft fields when preset authType is openai', () => {
    const draft = createCcPresetDraftFromPreset({
      name: 'openai-preset',
      authType: 'openai',
      env: {
        OPENAI_BASE_URL: 'https://api.example.com/v1',
        OPENAI_API_KEY: 'sk-test-123',
        OPENAI_MODEL: 'gpt-4o-mini',
      },
      contextWindow: 128_000,
    });

    expect(draft.authType).toBe('openai');
    expect(draft.baseUrl).toBe('https://api.example.com/v1');
    expect(draft.token).toBe('sk-test-123');
    expect(draft.model).toBe('gpt-4o-mini');
    expect(draft.contextWindow).toBe('128000');
  });

  it('builds an OpenAI preset with OPENAI_* env vars from draft', async () => {
    const { buildCcPresetFromDraft } = await import('../src/components/cc-preset-form.js');
    const preset = buildCcPresetFromDraft({
      name: 'My OpenAI Endpoint',
      authType: 'openai',
      baseUrl: 'https://api.example.com/v1',
      token: 'sk-secret-key',
      model: 'my-custom-model',
      contextWindow: '256000',
      customEnv: [{ key: 'EXTRA_VAR', value: 'hello' }],
      initMessage: 'init prompt',
      availableModels: [{ id: 'my-custom-model', name: 'My Custom Model' }],
    });

    expect(preset.authType).toBe('openai');
    expect(preset.name).toBe('My OpenAI Endpoint');
    expect(preset.defaultModel).toBe('my-custom-model');
    expect(preset.contextWindow).toBe(256000);
    expect(preset.initMessage).toBe('init prompt');
    expect(preset.env).toMatchObject({
      OPENAI_BASE_URL: 'https://api.example.com/v1',
      OPENAI_API_KEY: 'sk-secret-key',
      OPENAI_MODEL: 'my-custom-model',
      EXTRA_VAR: 'hello',
    });
  });

  it('builds an Anthropic preset with ANTHROPIC_* env vars from draft', async () => {
    const { buildCcPresetFromDraft } = await import('../src/components/cc-preset-form.js');
    const preset = buildCcPresetFromDraft({
      name: 'My Anthropic Endpoint',
      authType: 'anthropic',
      baseUrl: 'https://api.minimax.io/anthropic',
      token: 'anthropic-secret',
      model: 'MiniMax-M2.7',
      contextWindow: '1000000',
      customEnv: [],
      initMessage: '',
      availableModels: [],
    });

    expect(preset.authType).toBe('anthropic');
    expect(preset.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
      ANTHROPIC_API_KEY: 'anthropic-secret',
      ANTHROPIC_MODEL: 'MiniMax-M2.7',
    });
  });

  it('omits retired DuckDuckGo default initMessage from new and legacy drafts while keeping custom text', async () => {
    const { RETIRED_DEFAULT_CC_PRESET_INIT_MESSAGE } = await import('../../shared/cc-presets.js');
    const { buildCcPresetFromDraft, createDefaultCcPresetDraft } = await import('../src/components/cc-preset-form.js');

    expect(createDefaultCcPresetDraft().initMessage).toBe('');
    expect(
      createCcPresetDraftFromPreset({
        name: 'legacy',
        env: { ANTHROPIC_MODEL: 'm1' },
        initMessage: RETIRED_DEFAULT_CC_PRESET_INIT_MESSAGE,
      }).initMessage,
    ).toBe('');
    expect(
      buildCcPresetFromDraft({
        ...createDefaultCcPresetDraft(),
        name: 'clean',
        initMessage: RETIRED_DEFAULT_CC_PRESET_INIT_MESSAGE,
      }).initMessage,
    ).toBeUndefined();
    expect(
      buildCcPresetFromDraft({
        ...createDefaultCcPresetDraft(),
        name: 'custom',
        initMessage: 'Custom boot instruction',
      }).initMessage,
    ).toBe('Custom boot instruction');
  });

  it('round-trips OpenAI Responses wireApi, custom httpHeaders, modelCatalogUrl, and Codex TOML imports cleanly', async () => {
    const {
      buildCcPresetFromDraft,
      createCcPresetDraftFromImport,
      createCcPresetDraftFromPreset,
      validateDraftHttpHeaders,
    } = await import('../src/components/cc-preset-form.js');
    const { parseProviderConfigImport } = await import('../../shared/provider-config-import.js');

    const imported = parseProviderConfigImport(`
model_provider = "Relay"
model = "gpt-5.4"
review_model = "gpt-5.4-mini"
disable_response_storage = true

[model_providers.Relay]
name = "Relay"
base_url = "https://relay.example.com/v1/responses"
model_catalog_url = "https://relay.example.com/custom/models"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "sk-relay-toml"
http_headers = { "X-Client" = "imcodes" }
`);

    const draft = createCcPresetDraftFromImport(imported);
    expect(draft.authType).toBe('openai');
    expect(draft.wireApi).toBe('responses');
    expect(draft.baseUrl).toBe('https://relay.example.com/v1');
    expect(draft.modelCatalogUrl).toBe('https://relay.example.com/custom/models');
    expect(draft.reviewModel).toBe('gpt-5.4-mini');
    expect(draft.disableResponseStorage).toBe(true);
    expect(draft.requiresOpenaiAuth).toBe(false);
    expect(draft.token).toBe('sk-relay-toml');
    expect(draft.model).toBe('gpt-5.4');
    expect(draft.httpHeaders).toEqual([{ key: 'X-Client', value: 'imcodes' }]);

    const preset = buildCcPresetFromDraft({ ...draft, baseUrl: 'https://relay.example.com/v1/responses' });
    expect(preset.wireApi).toBe('responses');
    expect(preset.env.OPENAI_BASE_URL).toBe('https://relay.example.com/v1');
    expect(preset.modelCatalogUrl).toBe('https://relay.example.com/custom/models');
    expect(preset.reviewModel).toBe('gpt-5.4-mini');
    expect(preset.disableResponseStorage).toBe(true);
    expect(preset.requiresOpenaiAuth).toBe(false);
    expect(preset.httpHeaders).toEqual({ 'X-Client': 'imcodes' });

    const reloadedDraft = createCcPresetDraftFromPreset(preset);
    expect(reloadedDraft.wireApi).toBe('responses');
    expect(reloadedDraft.modelCatalogUrl).toBe('https://relay.example.com/custom/models');
    expect(reloadedDraft.reviewModel).toBe('gpt-5.4-mini');
    expect(reloadedDraft.disableResponseStorage).toBe(true);
    expect(reloadedDraft.requiresOpenaiAuth).toBe(false);
    expect(reloadedDraft.httpHeaders).toEqual([{ key: 'X-Client', value: 'imcodes' }]);

    expect(validateDraftHttpHeaders([{ key: 'Host', value: 'evil.com' }])).toBe('ccPreset.errorHeaderForbidden');
    expect(validateDraftHttpHeaders([{ key: ' Authorization', value: 'Bearer x' }])).toBe('ccPreset.errorHeaderName');
    expect(validateDraftHttpHeaders([{ key: '', value: 'orphan' }])).toBe('ccPreset.errorHeaderMissingName');
    expect(validateDraftHttpHeaders([{ key: 'X-Ok', value: 'val' }])).toBeNull();
  });

  it('preserves codexToolMode=direct across preset draft edit and JSON import roundtrip when editing only contextWindow', async () => {
    const {
      buildCcPresetFromDraft,
      createCcPresetDraftFromImport,
      createCcPresetDraftFromPreset,
    } = await import('../src/components/cc-preset-form.js');
    const { parseProviderConfigImport } = await import('../../shared/provider-config-import.js');

    const stored = {
      name: 'sc117-direct',
      authType: 'openai' as const,
      wireApi: 'responses' as const,
      codexToolMode: 'direct' as const,
      contextWindow: 458_000,
      defaultModel: 'sc117-qwen4-27b',
      env: {
        OPENAI_BASE_URL: 'https://sc117.example.com/v1',
        OPENAI_API_KEY: 'sk-sc117',
        OPENAI_MODEL: 'sc117-qwen4-27b',
      },
    };
    const draft = createCcPresetDraftFromPreset(stored);
    expect(draft.codexToolMode).toBe('direct');
    const rebuilt = buildCcPresetFromDraft({ ...draft, contextWindow: '300000' });
    expect(rebuilt.contextWindow).toBe(300_000);
    expect(rebuilt.codexToolMode).toBe('direct');

    const imported = parseProviderConfigImport(JSON.stringify({
      ...stored,
      codexToolMode: 'direct',
    }));
    const importedDraft = createCcPresetDraftFromImport(imported);
    expect(importedDraft.codexToolMode).toBe('direct');
    expect(buildCcPresetFromDraft(importedDraft).codexToolMode).toBe('direct');
  });

  it('preserves boolean codexSupportsSearchTool across draft, save, and JSON import roundtrip while dropping non-boolean values', async () => {
    const {
      buildCcPresetFromDraft,
      createCcPresetDraftFromImport,
      createCcPresetDraftFromPreset,
    } = await import('../src/components/cc-preset-form.js');
    const { parseProviderConfigImport } = await import('../../shared/provider-config-import.js');

    for (const flag of [true, false] as const) {
      const stored = {
        name: `sc117-search-${String(flag)}`,
        authType: 'openai' as const,
        wireApi: 'responses' as const,
        codexToolMode: 'direct' as const,
        codexSupportsSearchTool: flag,
        env: {
          OPENAI_BASE_URL: 'https://sc117.example.com/v1',
          OPENAI_API_KEY: 'sk-sc117',
          OPENAI_MODEL: 'sc117-qwen4-27b',
        },
      };
      const draft = createCcPresetDraftFromPreset(stored);
      expect(draft.codexSupportsSearchTool).toBe(flag);
      expect(buildCcPresetFromDraft(draft).codexSupportsSearchTool).toBe(flag);

      const imported = parseProviderConfigImport(JSON.stringify(stored));
      const importedDraft = createCcPresetDraftFromImport(imported);
      expect(importedDraft.codexSupportsSearchTool).toBe(flag);
      expect(buildCcPresetFromDraft(importedDraft).codexSupportsSearchTool).toBe(flag);
    }

    const malformedDraft = createCcPresetDraftFromPreset({
      name: 'bad-search-flag',
      authType: 'openai',
      codexSupportsSearchTool: 'true' as unknown as boolean,
      env: {
        OPENAI_BASE_URL: 'https://sc117.example.com/v1',
        OPENAI_API_KEY: 'sk-sc117',
        OPENAI_MODEL: 'sc117-qwen4-27b',
      },
    });
    expect(malformedDraft.codexSupportsSearchTool).toBeUndefined();
    expect(buildCcPresetFromDraft({ ...malformedDraft, codexSupportsSearchTool: 1 as unknown as boolean }).codexSupportsSearchTool).toBeUndefined();
  });
});
