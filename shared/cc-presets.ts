import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE } from './agent-types.js';
import { HERMES_AGENT_PROVIDER_ID } from './hermes-agent.js';

export const CC_PRESET_MSG = {
  LIST: 'cc.presets.list',
  LIST_RESPONSE: 'cc.presets.list_response',
  SAVE: 'cc.presets.save',
  SAVE_RESPONSE: 'cc.presets.save_response',
  DISCOVER_MODELS: 'cc.presets.discover_models',
  DISCOVER_MODELS_RESPONSE: 'cc.presets.discover_models_response',
} as const;

/**
 * Agent types that can act as a "custom provider SDK" compatibility layer —
 * they can be pointed at an arbitrary LLM API endpoint through a CC preset.
 *
 * The daemon dispatches preset resolution per provider, but membership is one
 * concept and must be stated once: a type present here without daemon support
 * (or the reverse) shows the user an option that silently starts as something
 * else.
 */
export const CUSTOM_PROVIDER_SDK_AGENT_TYPES: ReadonlySet<string> = new Set([
  'claude-code',
  'claude-code-sdk',
  CLAUDE_CODE_CLI_SDK_AGENT_TYPE,
  'qwen',
  'deepseek-harness',
  'pi',
  'kimi-sdk',
  HERMES_AGENT_PROVIDER_ID,
  'codex-sdk',
  'codex',
]);

export interface KimiLlmModelConfig {
  id: string;
  name?: string;
  contextWindow?: number;
}

export interface KimiLlmConfig {
  provider: string;
  providerType: 'anthropic' | 'openai_legacy';
  model: string;
  baseUrl: string;
  apiKey?: string;
  contextWindow?: number;
  models: KimiLlmModelConfig[];
}

export interface CcPresetSaveResponse {
  type: typeof CC_PRESET_MSG.SAVE_RESPONSE;
  requestId?: string;
  ok: boolean;
  version?: string;
  presets?: CcPreset[];
  conflict?: boolean;
  error?: string;
}

export type CcPresetTransportMode =
  | 'qwen-compatible-api'
  | 'claude-cli-preset';

export type CcPresetAuthType = 'anthropic' | 'openai';
export type CcPresetWireApi = 'chat' | 'responses';
export type CcPresetProtocol = 'anthropic' | 'openai_compatible' | 'openai_responses';

export interface CcPresetModelInfo {
  id: string;
  name?: string;
}

export interface CcPreset {
  name: string;
  env: Record<string, string>;
  contextWindow?: number;
  initMessage?: string;
  transportMode?: CcPresetTransportMode;
  authType?: CcPresetAuthType;
  wireApi?: CcPresetWireApi;
  httpHeaders?: Record<string, string>;
  modelCatalogUrl?: string;
  availableModels?: CcPresetModelInfo[];
  defaultModel?: string;
  lastDiscoveredAt?: number;
  modelDiscoveryError?: string;
}

const FORBIDDEN_CC_PRESET_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
]);

const VALID_HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNSAFE_HTTP_HEADER_VALUE_RE = /[\r\n\0]/;

export function validateHttpHeaderEntry(name: string, value: string): string | null {
  const trimmedName = name.trim();
  if (!trimmedName) return 'HTTP header name cannot be empty';
  if (!VALID_HTTP_HEADER_NAME_RE.test(trimmedName)) {
    return `Invalid HTTP header name "${trimmedName}"`;
  }
  if (FORBIDDEN_CC_PRESET_HEADERS.has(trimmedName.toLowerCase())) {
    return `Forbidden HTTP header "${trimmedName.toLowerCase()}"`;
  }
  if (UNSAFE_HTTP_HEADER_VALUE_RE.test(value)) {
    return `HTTP header "${trimmedName}" value contains forbidden control characters`;
  }
  return null;
}

export function sanitizeCcPresetHttpHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof rawVal !== 'string') continue;
    const key = rawKey.trim();
    if (!key || validateHttpHeaderEntry(key, rawVal) !== null) continue;
    const lower = key.toLowerCase();
    if (seenLower.has(lower)) {
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toLowerCase() === lower) delete out[existingKey];
      }
    }
    seenLower.add(lower);
    out[key] = rawVal.trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeCcPresetModelCatalogUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export const DEFAULT_CC_PRESET_CONTEXT_WINDOW = 1_000_000;
const LEGACY_MINIMAX_M3_CONTEXT_WINDOW = 200_000;

/**
 * MiniMax-M3 presets created before the 1M default shipped were persisted with
 * the old generic 200K value. Upgrade only that exact legacy/model pairing so
 * other providers and deliberate custom limits remain untouched.
 */
export function normalizeCcPresetContextWindow(
  contextWindow: number | undefined,
  model: string | undefined,
): number | undefined {
  if (
    contextWindow === LEGACY_MINIMAX_M3_CONTEXT_WINDOW
    && /^minimax-m3(?:$|[-_.])/i.test(model?.trim() ?? '')
  ) {
    return DEFAULT_CC_PRESET_CONTEXT_WINDOW;
  }
  return contextWindow;
}

export const RETIRED_DEFAULT_CC_PRESET_INIT_MESSAGE =
  'For web searches, use: curl -s "https://html.duckduckgo.com/html/?q=QUERY" | head -200. Replace QUERY with URL-encoded search terms.';

export function normalizeCcPresetInitMessage(value: string | undefined | null): string | undefined {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed === RETIRED_DEFAULT_CC_PRESET_INIT_MESSAGE) return undefined;
  return trimmed;
}

export function normalizeCcPresetName(name: string): string {
  return name.trim().toLowerCase();
}

function addUniqueModel(target: string[], value: string | undefined): void {
  const trimmed = value?.trim();
  if (trimmed && !target.includes(trimmed)) target.push(trimmed);
}

export function inferCcPresetAuthType(
  preset: Pick<CcPreset, 'env'> & Partial<Pick<CcPreset, 'authType'>>,
): CcPresetAuthType {
  return preset.authType ?? (preset.env['OPENAI_BASE_URL'] && !preset.env['ANTHROPIC_BASE_URL'] ? 'openai' : 'anthropic');
}

export function inferCcPresetProtocol(
  preset: Pick<CcPreset, 'env'> & Partial<Pick<CcPreset, 'authType' | 'wireApi'>>,
): CcPresetProtocol {
  if (inferCcPresetAuthType(preset) === 'anthropic') return 'anthropic';
  return preset.wireApi === 'responses' ? 'openai_responses' : 'openai_compatible';
}

export function piAiApiForCcPresetAuthType(
  authType?: CcPresetAuthType,
  wireApi?: CcPresetWireApi,
): 'anthropic-messages' | 'openai-completions' | 'openai-responses' {
  if (authType === 'openai') {
    return wireApi === 'responses' ? 'openai-responses' : 'openai-completions';
  }
  return 'anthropic-messages';
}

export function mergeCcPresetModelIds(primaryModel?: string, availableModels?: readonly string[]): string[] {
  const merged: string[] = [];
  addUniqueModel(merged, primaryModel);
  for (const id of availableModels ?? []) addUniqueModel(merged, id);
  return merged;
}

/**
 * Runtime-authoritative model for a preset.
 *
 * CC presets are env bundles first; `defaultModel` is UI/discovery metadata.
 * Prefer the launch env model so stale discovery data cannot override what the
 * preset actually pins for provider startup.
 */
export function getCcPresetEffectiveModel(
  preset: Pick<CcPreset, 'defaultModel' | 'env'> & Partial<Pick<CcPreset, 'authType'>>,
): string | undefined {
  const isOpenAi = inferCcPresetAuthType(preset) === 'openai';
  const model = isOpenAi
    ? (preset.env['OPENAI_MODEL']?.trim() || preset.defaultModel?.trim() || preset.env['ANTHROPIC_MODEL']?.trim() || '')
    : (preset.env['ANTHROPIC_MODEL']?.trim() || preset.defaultModel?.trim() || preset.env['OPENAI_MODEL']?.trim() || '');
  return model || undefined;
}

export function getCcPresetAvailableModelIds(
  preset: Pick<CcPreset, 'availableModels' | 'defaultModel' | 'env'>,
): string[] {
  const models: string[] = [];
  addUniqueModel(models, preset.env['ANTHROPIC_MODEL']);
  addUniqueModel(models, preset.defaultModel);
  addUniqueModel(models, preset.env['OPENAI_MODEL']);
  for (const model of preset.availableModels ?? []) addUniqueModel(models, model.id);
  return models;
}

export function normalizeCodexBaseUrl(rawUrl: string): string {
  let url = rawUrl.trim().replace(/\/+$/, '');
  if (url.endsWith('/anthropic')) {
    url = `${url.slice(0, -'/anthropic'.length)}/v1`;
  } else if (!url.endsWith('/v1') && !url.includes('/v1/')) {
    url = `${url}/v1`;
  }
  return url;
}

export function normalizeCodexProviderId(presetName: string): string {
  const clean = presetName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const reserved = new Set(['responses', 'openai', 'amazon-bedrock', 'amazon-bedrock-runtime', 'ollama']);
  if (!clean || reserved.has(clean)) {
    return `custom_${clean || 'provider'}`;
  }
  return clean;
}
