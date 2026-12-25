import { describe, expect, it } from 'vitest';
import { __testing__ } from '../../src/context/summary-compressor.js';
import { AGY_FALLBACK_MODEL_IDS, isAgyModelId, normalizeAgyModelId } from '../../shared/agy-agent.js';
import { DEFAULT_AGY_CONTEXT_MODEL } from '../../shared/shared-context-runtime-config.js';
import { selectLightestCompressionModel } from '../../shared/supervision-execution-pool.js';

const {
  classifyCompressionError,
  isModelUnavailableForFallback,
  selectFallbackCompressionModel,
} = __testing__;

/**
 * Regression: missing-agent-CLI errors must classify as PERMANENT (not retryable).
 *
 * Real-world hit: node-213 ran imcodes daemon configured with
 * `claude-code-sdk` as the primary compression backend, but had no `claude` CLI
 * installed. The Anthropic Claude Agent SDK threw
 *   "Claude Code native binary not found at claude. Please ensure Claude Code
 *    is installed via native installer or specify a valid path with
 *    options.pathToClaudeCodeExecutable."
 * Without classification, this fell through to the default `transient` branch
 * and triggered 3 retries × 1-8 s = up to ~27 s of wasted active time per
 * compression call. With the next materialization tick at 10 s, the
 * compression queue stayed `active=true, queued>=1, idle=false` indefinitely.
 *
 * That made `getCompressionQueueState().idle` permanently false, which made
 * the daemon-upgrade gate (`if (!compressionState.idle) block`) reject every
 * server-pushed upgrade. The daemon was thus pinned at an old version that
 * also had a phantom-SIGTERM bug, producing a 13-second restart loop and a
 * 4-hour outage on host 213 before manual intervention.
 *
 * Fix locked here: an agent-CLI-missing error MUST be permanent. The retry
 * loop fails fast, the circuit breaker opens after one tick, control falls
 * through to the backup backend (then local fallback), and the compression
 * lane releases in <50 ms instead of holding for tens of seconds.
 */
describe('classifyCompressionError — agent CLI missing is permanent', () => {
  it.each([
    {
      name: 'Claude Code native binary not found (raw Anthropic SDK)',
      err: new ReferenceError(
        'Claude Code native binary not found at claude. Please ensure Claude Code '
        + 'is installed via native installer or specify a valid path with '
        + 'options.pathToClaudeCodeExecutable.',
      ),
    },
    {
      name: 'Codex binary not found (imcodes provider wrapper)',
      err: new Error('Codex binary not found: spawn codex ENOENT'),
    },
    {
      name: 'Cursor binary not found (imcodes provider wrapper)',
      err: new Error('Cursor binary not found: ENOENT'),
    },
    {
      name: 'spawn ENOENT from Node child_process',
      err: new Error('spawn claude ENOENT'),
    },
    {
      name: 'spawn ENOENT for a different agent name',
      err: new Error('spawn /usr/local/bin/qwen ENOENT'),
    },
    {
      name: 'shell-level command not found',
      err: new Error('claude: command not found'),
    },
    {
      name: 'PROVIDER_NOT_FOUND error code from imcodes shared taxonomy',
      err: new Error('PROVIDER_NOT_FOUND: gemini binary missing'),
    },
  ])('classifies "$name" as permanent (agent_missing)', ({ err }) => {
    const c = classifyCompressionError(err);
    expect(c.retryable).toBe(false);
    expect(c.code).toBe('agent_missing');
  });

  it('does NOT misclassify legitimate transient errors as agent_missing', () => {
    expect(classifyCompressionError(new Error('socket timeout while reading')))
      .toEqual({ retryable: true, code: 'timeout' });
    expect(classifyCompressionError(new Error('connection reset by peer')))
      .toEqual({ retryable: true, code: 'transient' });
    expect(classifyCompressionError(new Error('empty response from provider')))
      .toEqual({ retryable: true, code: 'empty_response' });
  });

  it('still classifies auth/quota errors permanently (regression on existing rules)', () => {
    expect(classifyCompressionError(new Error('Unauthorized')))
      .toEqual({ retryable: false, code: 'auth' });
    expect(classifyCompressionError(new Error('rate limit exceeded')))
      .toEqual({ retryable: false, code: 'quota' });
  });

  it('does NOT match strings that merely mention "binary" without "not found"', () => {
    // Defensive: ensure we don't catch e.g. legitimate base64 binary payloads
    // or "binary" appearing in unrelated error text. Only the "not found"
    // shapes count.
    const c = classifyCompressionError(new Error('binary content too large for prompt'));
    expect(c.code).not.toBe('agent_missing');
  });
});

describe('classifyCompressionError — model-unavailable CONFIG_ERROR is permanent model error', () => {
  it('classifies exact Antigravity unavailable model CONFIG_ERROR as non-retryable model error', () => {
    const err = new Error('Provider error: CONFIG_ERROR — Selected Antigravity model is unavailable; choose a supported model and retry.');
    expect(classifyCompressionError(err)).toEqual({ retryable: false, code: 'model' });
    expect(isModelUnavailableForFallback(err)).toBe(true);
  });

  it('classifies other model-unavailable shapes as permanent model errors while keeping auth/quota/agent_missing distinct', () => {
    expect(classifyCompressionError(new Error('CONFIG_ERROR — invalid model specified'))).toEqual({ retryable: false, code: 'model' });
    expect(classifyCompressionError(new Error('CONFIG_ERROR — unknown model'))).toEqual({ retryable: false, code: 'model' });
    expect(classifyCompressionError(new Error('CONFIG_ERROR — unsupported model'))).toEqual({ retryable: false, code: 'model' });
    expect(classifyCompressionError(new Error('Selected custom model is unavailable'))).toEqual({ retryable: false, code: 'model' });

    expect(classifyCompressionError(new Error('CONFIG_ERROR — apiKey is required'))).toEqual({ retryable: false, code: 'auth' });
    expect(classifyCompressionError(new Error('CONFIG_ERROR — API key is required'))).toEqual({ retryable: false, code: 'auth' });
    expect(classifyCompressionError(new Error('CONFIG_ERROR — not authenticated'))).toEqual({ retryable: false, code: 'auth' });
    expect(classifyCompressionError(new Error('CONFIG_ERROR — binary not found'))).toEqual({ retryable: false, code: 'agent_missing' });
    expect(classifyCompressionError(new Error('CONFIG_ERROR — quota exceeded'))).toEqual({ retryable: false, code: 'quota' });

    // Must NOT misclassify auth/non-model CONFIG_ERROR shapes as model errors.
    const authMethodErr = new Error('CONFIG_ERROR — unsupported authentication method');
    expect(classifyCompressionError(authMethodErr)).toEqual({ retryable: false, code: 'auth' });
    expect(isModelUnavailableForFallback(authMethodErr)).toBe(false);

    const authMethodNotSupported = new Error('Provider error: CONFIG_ERROR — Authentication method not supported');
    expect(classifyCompressionError(authMethodNotSupported)).toEqual({ retryable: false, code: 'auth' });
    expect(isModelUnavailableForFallback(authMethodNotSupported)).toBe(false);

    const agyAuthRequired = new Error('Provider error: AUTH_FAILED — Antigravity authentication is required. Complete the official CLI login and retry.');
    expect(classifyCompressionError(agyAuthRequired)).toEqual({ retryable: false, code: 'auth' });
    expect(isModelUnavailableForFallback(agyAuthRequired)).toBe(false);

    const agyCliMissing = new Error('The Antigravity CLI (`agy`) was not found. Install it, or set AGY_CLI_PATH.');
    expect(classifyCompressionError(agyCliMissing)).toEqual({ retryable: false, code: 'agent_missing' });
    expect(isModelUnavailableForFallback(agyCliMissing)).toBe(false);

    const serviceUnavailable = new Error('CONFIG_ERROR — Service temporarily unavailable');
    expect(classifyCompressionError(serviceUnavailable)).toEqual({ retryable: true, code: 'transient' });
    expect(isModelUnavailableForFallback(serviceUnavailable)).toBe(false);

    const toolParamUnsupported = new Error('CONFIG_ERROR — tool parameter not supported');
    expect(classifyCompressionError(toolParamUnsupported)).toEqual({ retryable: true, code: 'transient' });
    expect(isModelUnavailableForFallback(toolParamUnsupported)).toBe(false);

    // Structured model-unavailable errors with dotted/quoted/slashed model IDs MUST classify as model errors.
    expect(classifyCompressionError({ code: 'CONFIG_ERROR', message: 'Model gemini-3.8-flash-low is unavailable' }))
      .toEqual({ retryable: false, code: 'model' });
    expect(classifyCompressionError({ code: 'CONFIG_ERROR', message: 'Model gpt-5.4-mini is unavailable' }))
      .toEqual({ retryable: false, code: 'model' });
    expect(classifyCompressionError({ code: 'CONFIG_ERROR', message: "Model 'opencode/big-pickle.v2' is not found" }))
      .toEqual({ retryable: false, code: 'model' });
    expect(classifyCompressionError({ code: 'CONFIG_ERROR', message: 'Model "claude-3.5-sonnet" is not supported' }))
      .toEqual({ retryable: false, code: 'model' });
    expect(classifyCompressionError({ code: 'model_not_found', message: 'There is an issue with the selected model' }))
      .toEqual({ retryable: false, code: 'model' });
    expect(classifyCompressionError({ code: 'authentication_failed', message: 'Please sign in' }))
      .toEqual({ retryable: false, code: 'auth' });
    expect(classifyCompressionError({ code: 'rate_limit', message: 'Slow down' }))
      .toEqual({ retryable: false, code: 'quota' });

    // Structured ProviderError objects (without Error wrapper) must classify accurately.
    expect(classifyCompressionError({ code: 'AUTH_FAILED', message: 'Antigravity authentication is required.' }))
      .toEqual({ retryable: false, code: 'auth' });
    expect(classifyCompressionError({ code: 'RATE_LIMITED', message: 'too many requests' }))
      .toEqual({ retryable: false, code: 'quota' });
    expect(classifyCompressionError({ code: 'CONFIG_ERROR', message: 'Selected Antigravity model is unavailable' }))
      .toEqual({ retryable: false, code: 'model' });
    expect(isModelUnavailableForFallback({ code: 'CONFIG_ERROR', message: 'Selected Antigravity model is unavailable' }))
      .toBe(true);

    // Server proxy unavailable is permanent model error but must NOT trigger catalog fallback.
    const proxyErr = new Error('compression_proxy_unavailable (503)');
    expect(classifyCompressionError(proxyErr)).toEqual({ retryable: false, code: 'model' });
    expect(isModelUnavailableForFallback(proxyErr)).toBe(false);
  });

  it('selectFallbackCompressionModel ignores static-fallback, excludes failed models, and prefers lightweight candidates', () => {
    expect(selectFallbackCompressionModel('agy-sdk', null, new Set())).toBeNull();
    expect(selectFallbackCompressionModel('agy-sdk', {
      models: [{ id: DEFAULT_AGY_CONTEXT_MODEL }],
      defaultModel: DEFAULT_AGY_CONTEXT_MODEL,
      modelCatalogSource: 'static-fallback',
    }, new Set())).toBeNull();

    // Prefers DEFAULT_AGY_CONTEXT_MODEL for agy-sdk when available
    expect(selectFallbackCompressionModel('agy-sdk', {
      models: [
        { id: 'gemini-4-carbon-high' },
        { id: 'gemini-3.9-flash-low' },
        { id: DEFAULT_AGY_CONTEXT_MODEL },
      ],
      defaultModel: 'gemini-4-carbon-high',
      modelCatalogSource: 'live',
    }, new Set(['gemini-3.8-flash-low']))).toBe(DEFAULT_AGY_CONTEXT_MODEL);

    // Tier-first (secondary beats flagship): carbon-high (secondary) beats helium-low (flagship),
    // while carbon-low beats carbon-high within the same tier.
    expect(selectFallbackCompressionModel('agy-sdk', {
      models: [
        { id: 'gemini-4-carbon-high' },
        { id: 'gemini-4-helium-low' },
        { id: DEFAULT_AGY_CONTEXT_MODEL },
      ],
      defaultModel: 'gemini-4-carbon-high',
      modelCatalogSource: 'live',
    }, new Set([DEFAULT_AGY_CONTEXT_MODEL.toUpperCase()]))).toBe('gemini-4-carbon-high');
    expect(selectFallbackCompressionModel('agy-sdk', {
      models: [
        { id: 'gemini-4-carbon-high' },
        { id: 'gemini-4-carbon-low' },
        { id: DEFAULT_AGY_CONTEXT_MODEL },
      ],
      defaultModel: 'gemini-4-carbon-high',
      modelCatalogSource: 'live',
    }, new Set([DEFAULT_AGY_CONTEXT_MODEL.toUpperCase()]))).toBe('gemini-4-carbon-low');

    // Falls back to generic *-low, then defaultModel, then first remaining model
    expect(selectFallbackCompressionModel('codex-sdk', {
      models: [{ id: 'model-a' }, { id: 'model-b-low' }],
      defaultModel: 'model-a',
      modelCatalogSource: 'live',
    }, new Set())).toBe('model-b-low');

    expect(selectFallbackCompressionModel('codex-sdk', {
      models: [{ id: 'model-a' }, { id: 'model-b' }],
      defaultModel: 'model-b',
      modelCatalogSource: 'live',
    }, new Set())).toBe('model-b');

    expect(selectFallbackCompressionModel('codex-sdk', {
      models: [{ id: 'model-a' }, { id: 'model-b' }],
      modelCatalogSource: 'live',
    }, new Set(['model-a']))).toBe('model-b');
  });

  it('keeps historical gemini-3.8-flash-low recognition and fallback catalog compatibility intact', () => {
    expect(AGY_FALLBACK_MODEL_IDS).toContain('gemini-3.8-flash-low');
    expect(isAgyModelId('gemini-3.8-flash-low')).toBe(true);
    expect(normalizeAgyModelId('gemini-3.8-flash-low')).toBe('gemini-3.8-flash-low');
  });

  it('selectLightestCompressionModel picks gemini-4-hydrogen-low from real agy models and handles retirements/unknowns', () => {
    const realAgyModels = [
      'gemini-4-neon-high',
      'gemini-4-neon-low',
      'gemini-4-carbon-high',
      'gemini-4-carbon-low',
      'gemini-4-helium-high',
      'gemini-4-helium-low',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-low',
      'claude-haiku-4-5',
      'orchestrator-neon',
    ];
    expect(selectLightestCompressionModel('agy-sdk', realAgyModels)).toBe('gemini-4-hydrogen-low');

    // When hydrogen-low is retired, picks next lightest Gemini -low (carbon-low), excluding orchestrator & Claude.
    const withoutHydrogenLow = realAgyModels.filter((id) => id !== 'gemini-4-hydrogen-low');
    expect(selectLightestCompressionModel('agy-sdk', withoutHydrogenLow)).toBe('gemini-4-carbon-low');

    // Unknown lightweight new model (gemini-5-lithium-low) ranks ahead of secondary/flagship models,
    // while heavyweight unknown (gemini-5-pro-low) does not outrank secondary.
    expect(selectLightestCompressionModel('agy-sdk', [
      'gemini-4-neon-low',
      'gemini-4-carbon-low',
      'gemini-5-lithium-low',
      'gemini-5-pro-low',
    ])).toBe('gemini-5-lithium-low');
    expect(selectLightestCompressionModel('agy-sdk', [
      'gemini-4-neon-low',
      'gemini-4-carbon-low',
      'gemini-5-pro-low',
    ])).toBe('gemini-4-carbon-low');

    // codex-sdk and claude-code-sdk pick lightest economy models.
    expect(selectLightestCompressionModel('codex-sdk', [
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.4-mini',
    ], { preferredModel: 'gpt-6-luna' })).toBe('gpt-6-luna');
    expect(selectLightestCompressionModel('codex-sdk', [
      'gpt-6-astra',
      'gpt-6-sol',
      'gpt-6-luna',
      'gpt-5.4-mini',
    ], { preferredModel: 'gpt-6-luna', excludedModels: ['gpt-6-luna'] })).toBe('gpt-5.4-mini');
    expect(selectLightestCompressionModel('claude-code-sdk', [
      'claude-opus-4-7',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
    ])).toBe('claude-haiku-4-5');

    // Empty or static-fallback catalogs return undefined.
    expect(selectLightestCompressionModel('agy-sdk', [])).toBeUndefined();
    expect(selectLightestCompressionModel('agy-sdk', realAgyModels, { modelCatalogSource: 'static-fallback' })).toBeUndefined();
  });
});
