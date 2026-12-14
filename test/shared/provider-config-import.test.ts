import { describe, expect, it } from 'vitest';
import {
  parseProviderConfigImport,
  PROVIDER_CONFIG_IMPORT_ERROR,
  ProviderConfigImportError,
} from '../../shared/provider-config-import.js';
import { piAiApiForCcPresetAuthType } from '../../shared/cc-presets.js';

describe('provider config import (Codex config.toml & CcPreset JSON)', () => {
  it('parses full Codex config.toml with model_provider, [model_providers.<id>], wire_api=responses, and inline http_headers', () => {
    const toml = `
# Relay configuration
model_provider = "MyRelay"
model = "gpt-5.4"
review_model = "gpt-5.4-mini"
disable_response_storage = true

[model_providers.MyRelay]
name = "MyRelay"
base_url = "https://relay.example.com/v1" # trailing comment
model_catalog_url = "https://relay.example.com/custom/models"
wire_api = "responses"
requires_openai_auth = true
experimental_bearer_token = "sk-test-token-123#with-hash"
http_headers = { "X-Relay-Client" = "imcodes", "X-Region" = "us-east" }
`;

    const parsed = parseProviderConfigImport(toml);
    expect(parsed).toEqual({
      sourceFormat: 'codex_toml',
      name: 'MyRelay',
      protocol: 'openai_responses',
      authType: 'openai',
      wireApi: 'responses',
      baseUrl: 'https://relay.example.com/v1',
      modelCatalogUrl: 'https://relay.example.com/custom/models',
      apiKey: 'sk-test-token-123#with-hash',
      model: 'gpt-5.4',
      reviewModel: 'gpt-5.4-mini',
      disableResponseStorage: true,
      requiresOpenaiAuth: true,
      httpHeaders: {
        'X-Relay-Client': 'imcodes',
        'X-Region': 'us-east',
      },
    });
  });

  it('supports quoted section names, CRLF, sub-table http_headers, multiline inline tables, and chat/anthropic wire_api variants', () => {
    const chatToml = [
      'model_provider = "team-gateway"',
      'review_model = "deepseek-v3"',
      '',
      '[model_providers."team-gateway"]',
      'name = "Team Gateway"',
      'base_url = "https://gw.example.com/v1"',
      'wire_api = "chat"',
      'experimental_bearer_token = "sk-chat-1"',
      'http_headers = {',
      '  "X-Team" = "core",',
      '  "X-Env" = "staging",',
      '}',
      '',
      '[model_providers."team-gateway".http_headers]',
      '"X-Sub-Header" = "sub-value"',
    ].join('\r\n');

    const chatParsed = parseProviderConfigImport(chatToml);
    expect(chatParsed).toMatchObject({
      sourceFormat: 'codex_toml',
      name: 'Team Gateway',
      protocol: 'openai_compatible',
      authType: 'openai',
      wireApi: 'chat',
      baseUrl: 'https://gw.example.com/v1',
      apiKey: 'sk-chat-1',
      model: 'deepseek-v3',
      reviewModel: 'deepseek-v3',
      httpHeaders: {
        'X-Team': 'core',
        'X-Env': 'staging',
        'X-Sub-Header': 'sub-value',
      },
    });

    const anthropicToml = `
[model_providers.claude_proxy]
base_url = "https://claude.example.com/anthropic"
wire_api = "anthropic"
api_key = "sk-ant-test"
model = "claude-sonnet-4-6"
`;
    const antParsed = parseProviderConfigImport(anthropicToml);
    expect(antParsed).toMatchObject({
      sourceFormat: 'codex_toml',
      name: 'claude_proxy',
      protocol: 'anthropic',
      authType: 'anthropic',
      baseUrl: 'https://claude.example.com/anthropic',
      apiKey: 'sk-ant-test',
      model: 'claude-sonnet-4-6',
    });
    expect(antParsed.wireApi).toBeUndefined();
  });

  it('matches model_provider case-insensitively and defaults omitted wire_api appropriately', () => {
    const toml = `
model_provider = "OpenAI"
model = "gpt-5"

[model_providers.openai]
base_url = "https://custom.example.com/v1"
experimental_bearer_token = "sk-case-1"
`;
    const parsed = parseProviderConfigImport(toml);
    expect(parsed.protocol).toBe('openai_responses');
    expect(parsed.authType).toBe('openai');
    expect(parsed.wireApi).toBe('responses');
    expect(parsed.name).toBe('openai');
  });

  it('preserves 100% backward compatibility with legacy and extended CcPreset JSON exports', () => {
    const legacyJson = JSON.stringify({
      name: 'LegacyMiniMax',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.minimax.io/anthropic',
        ANTHROPIC_API_KEY: 'sk-legacy-1',
        ANTHROPIC_MODEL: 'MiniMax-M2.7',
        CUSTOM_FLAG: 'yes',
      },
      contextWindow: 1_000_000,
    });
    const parsedLegacy = parseProviderConfigImport(legacyJson);
    expect(parsedLegacy).toMatchObject({
      sourceFormat: 'json',
      name: 'LegacyMiniMax',
      protocol: 'anthropic',
      authType: 'anthropic',
      baseUrl: 'https://api.minimax.io/anthropic',
      apiKey: 'sk-legacy-1',
      model: 'MiniMax-M2.7',
      contextWindow: 1_000_000,
      customEnv: [{ key: 'CUSTOM_FLAG', value: 'yes' }],
    });

    const responsesJson = JSON.stringify({
      name: 'RelayResponses',
      authType: 'openai',
      wireApi: 'responses',
      modelCatalogUrl: 'https://relay.example.com/models',
      httpHeaders: { 'X-Relay': 'v1' },
      env: {
        OPENAI_BASE_URL: 'https://relay.example.com/v1',
        OPENAI_API_KEY: 'sk-resp-1',
        OPENAI_MODEL: 'gpt-5.4',
      },
    });
    const parsedResp = parseProviderConfigImport(responsesJson);
    expect(parsedResp).toMatchObject({
      sourceFormat: 'json',
      name: 'RelayResponses',
      protocol: 'openai_responses',
      authType: 'openai',
      wireApi: 'responses',
      baseUrl: 'https://relay.example.com/v1',
      modelCatalogUrl: 'https://relay.example.com/models',
      apiKey: 'sk-resp-1',
      model: 'gpt-5.4',
      httpHeaders: { 'X-Relay': 'v1' },
    });
  });

  it('rejects forbidden headers, whitespace header names, CRLF header values, and malformed configs without echoing user input in errors', () => {
    const secretToken = 'sk-ultra-secret-must-not-echo-999';
    const forbiddenHostToml = `
[model_providers.bad]
base_url = "https://bad.example.com/v1"
experimental_bearer_token = "${secretToken}"
http_headers = { "Host" = "evil.example.com" }
`;
    let hostErr: unknown;
    try {
      parseProviderConfigImport(forbiddenHostToml);
    } catch (err) {
      hostErr = err;
    }
    expect(hostErr).toBeInstanceOf(ProviderConfigImportError);
    expect((hostErr as ProviderConfigImportError).code).toBe(PROVIDER_CONFIG_IMPORT_ERROR.FORBIDDEN_HEADER);
    expect((hostErr as Error).message).not.toContain('Host');
    expect((hostErr as Error).message).not.toContain('host');
    expect((hostErr as Error).message).not.toContain(secretToken);

    const paddedHeaderToml = `
[model_providers.bad]
base_url = "https://bad.example.com/v1"
http_headers = { " X-Spaced " = "val" }
`;
    let spacedErr: unknown;
    try {
      parseProviderConfigImport(paddedHeaderToml);
    } catch (err) {
      spacedErr = err;
    }
    expect(spacedErr).toBeInstanceOf(ProviderConfigImportError);
    expect((spacedErr as ProviderConfigImportError).code).toBe(PROVIDER_CONFIG_IMPORT_ERROR.INVALID_HEADER_NAME);
    expect((spacedErr as Error).message).not.toContain('X-Spaced');

    const crlfHeaderToml = `
[model_providers.bad]
base_url = "https://bad.example.com/v1"
experimental_bearer_token = "${secretToken}"
http_headers = { "X-Custom" = "ok\\r\\nInjected: ${secretToken}" }
`;
    let caughtMessage = '';
    try {
      parseProviderConfigImport(crlfHeaderToml);
    } catch (err) {
      caughtMessage = (err as Error).message;
    }
    expect(caughtMessage).toMatch(/forbidden control characters/);
    expect(caughtMessage).not.toContain('X-Custom');
    expect(caughtMessage).not.toContain(secretToken);

    const badSyntaxToml = `
[model_providers.broken
base_url = "https://bad.example.com/v1"
experimental_bearer_token = "${secretToken}"
`;
    let syntaxErr = '';
    try {
      parseProviderConfigImport(badSyntaxToml);
    } catch (err) {
      syntaxErr = (err as Error).message;
    }
    expect(syntaxErr).toContain('TOML');
    expect(syntaxErr).not.toContain('broken');
    expect(syntaxErr).not.toContain(secretToken);

    expect(() => parseProviderConfigImport('')).toThrow(/empty/i);
    expect(() => parseProviderConfigImport('{bad json')).toThrow(/Invalid JSON/);
  });

  it('strips protocol endpoint suffixes cleanly across TOML and JSON imports and preserves unset booleans', () => {
    expect(parseProviderConfigImport(`
[model_providers.chat_ep]
base_url = "https://gw.example.com/v1/chat/completions"
wire_api = "chat"
`).baseUrl).toBe('https://gw.example.com/v1');

    expect(parseProviderConfigImport(`
[model_providers.resp_ep]
base_url = "https://resp.example.com/v1/responses"
wire_api = "responses"
`).baseUrl).toBe('https://resp.example.com/v1');

    expect(parseProviderConfigImport(`
[model_providers.ant_ep]
base_url = "https://ant.example.com/v1/messages"
wire_api = "anthropic"
`).baseUrl).toBe('https://ant.example.com');

    const minimalResp = parseProviderConfigImport(`
[model_providers.min]
base_url = "https://min.example.com/v1"
wire_api = "responses"
`);
    expect(minimalResp.disableResponseStorage).toBeUndefined();
    expect(minimalResp.requiresOpenaiAuth).toBeUndefined();
    expect(minimalResp.reviewModel).toBeUndefined();
  });

  it('maps Pi-AI wire API consistently across all 3 protocols', () => {
    expect(piAiApiForCcPresetAuthType('anthropic')).toBe('anthropic-messages');
    expect(piAiApiForCcPresetAuthType('openai')).toBe('openai-completions');
    expect(piAiApiForCcPresetAuthType('openai', 'chat')).toBe('openai-completions');
    expect(piAiApiForCcPresetAuthType('openai', 'responses')).toBe('openai-responses');
  });

  it('preserves boolean codexSupportsSearchTool and drops non-boolean values in JSON imports', () => {
    const enabled = parseProviderConfigImport(JSON.stringify({
      name: 'optin',
      authType: 'openai',
      wireApi: 'responses',
      codexToolMode: 'direct',
      codexSupportsSearchTool: true,
      env: { OPENAI_BASE_URL: 'https://optin.example.com/v1', OPENAI_API_KEY: 'sk-1', OPENAI_MODEL: 'm1' },
    }));
    expect(enabled.codexSupportsSearchTool).toBe(true);
    expect(enabled.preset?.codexSupportsSearchTool).toBe(true);

    const disabled = parseProviderConfigImport(JSON.stringify({
      name: 'explicit-false',
      authType: 'openai',
      wireApi: 'responses',
      codexSupportsSearchTool: false,
      env: { OPENAI_BASE_URL: 'https://off.example.com/v1', OPENAI_API_KEY: 'sk-2', OPENAI_MODEL: 'm2' },
    }));
    expect(disabled.codexSupportsSearchTool).toBe(false);
    expect(disabled.preset?.codexSupportsSearchTool).toBe(false);

    for (const bad of ['true', 1, null, { flag: true }]) {
      const parsed = parseProviderConfigImport(JSON.stringify({
        name: 'bad-flag',
        authType: 'openai',
        codexSupportsSearchTool: bad,
        env: { OPENAI_BASE_URL: 'https://bad.example.com/v1', OPENAI_API_KEY: 'sk-3', OPENAI_MODEL: 'm3' },
      }));
      expect(parsed.codexSupportsSearchTool).toBeUndefined();
      expect(parsed.preset?.codexSupportsSearchTool).toBeUndefined();
    }
  });
});
