import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE, OPENCODE_SDK_AGENT_TYPE } from './agent-types.js';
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
  // Only the managed SDK transport (`opencode-sdk`) belongs here; process-agent
  // `'opencode'` is a tmux PTY driver without preset transport resolution.
  OPENCODE_SDK_AGENT_TYPE,
  'codex-sdk',
  'codex',
]);

export const CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE = 'CODEX_UNSUPPORTED_PRESET_PROTOCOL' as const;
export const OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE = 'OPENCODE_PRESET_ERROR' as const;
export const OPENCODE_PRESET_PROVIDER_PREFIX = 'imcodes-' as const;
export const OPENCODE_PRESET_KEY_ENV_PREFIX = 'IMCODES_OC_PRESET_KEY_' as const;

export type OpencodeNpmPackage =
  | '@ai-sdk/anthropic'
  | '@ai-sdk/openai-compatible'
  | '@ai-sdk/openai';

export interface OpencodeProviderEntry {
  npm: OpencodeNpmPackage;
  name: string;
  options: {
    baseURL: string;
    apiKey?: string;
    headers?: Record<string, string>;
  };
  models: Record<string, {
    name: string;
    limit?: {
      context: number;
      output: number;
    };
  }>;
}

export interface OpencodePresetConfig {
  presetName: string;
  providerId: string;
  baseUrl: string;
  protocol: CcPresetProtocol;
  npmPackage: OpencodeNpmPackage;
  providerConfig: Record<string, OpencodeProviderEntry>;
  model: string;
  availableModels: string[];
  contextWindow?: number;
  apiKeyEnvVar?: string;
  hostIdentityKey: string;
}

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
export type CcPresetCodexToolMode = 'code_mode_only' | 'direct';

export interface CodexModelProviderConfig {
  providerId: string;
  baseUrl: string;
  apiKey?: string;
  wireApi?: CcPresetWireApi;
  httpHeaders?: Record<string, string>;
  modelCatalogUrl?: string;
  reviewModel?: string;
  disableResponseStorage?: boolean;
  requiresOpenaiAuth?: boolean;
  contextWindow?: number;
  models?: string[];
  codexToolMode?: CcPresetCodexToolMode;
  codexSupportsSearchTool?: boolean;
}

export function normalizeCcPresetCodexToolMode(raw: unknown): CcPresetCodexToolMode | undefined {
  return raw === 'code_mode_only' || raw === 'direct' ? raw : undefined;
}

export function normalizeCcPresetCodexSupportsSearchTool(raw: unknown): boolean | undefined {
  return typeof raw === 'boolean' ? raw : undefined;
}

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
  reviewModel?: string;
  disableResponseStorage?: boolean;
  requiresOpenaiAuth?: boolean;
  codexToolMode?: CcPresetCodexToolMode;
  codexSupportsSearchTool?: boolean;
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

export type HttpHeaderValidationErrorCode =
  | 'empty_header_name'
  | 'invalid_header_name'
  | 'forbidden_header'
  | 'invalid_header_value';

/**
 * Validates raw HTTP header name & value WITHOUT trimming the header name first so
 * leading/trailing whitespace or control characters in header names are always rejected.
 */
export function validateHttpHeaderEntry(name: string, value: string): HttpHeaderValidationErrorCode | null {
  if (!name || !name.trim()) return 'empty_header_name';
  if (!VALID_HTTP_HEADER_NAME_RE.test(name)) {
    return 'invalid_header_name';
  }
  if (FORBIDDEN_CC_PRESET_HEADERS.has(name.toLowerCase())) {
    return 'forbidden_header';
  }
  if (UNSAFE_HTTP_HEADER_VALUE_RE.test(value)) {
    return 'invalid_header_value';
  }
  return null;
}

export function sanitizeCcPresetHttpHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof rawVal !== 'string') continue;
    if (validateHttpHeaderEntry(rawKey, rawVal) !== null) continue;
    const lower = rawKey.toLowerCase();
    if (seenLower.has(lower)) {
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toLowerCase() === lower) delete out[existingKey];
      }
    }
    seenLower.add(lower);
    out[rawKey] = rawVal.trim();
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

export function hasCcPresetDiscoveryEndpoint(
  baseUrl: string | undefined,
  modelCatalogUrl: string | undefined,
): boolean {
  return Boolean(baseUrl?.trim() || normalizeCcPresetModelCatalogUrl(modelCatalogUrl));
}

export function hasCcPresetDiscoveryCredentials(
  apiKey: string | undefined,
  httpHeaders?: Record<string, string> | ReadonlyArray<{ key: string; value: string }>,
): boolean {
  if (apiKey?.trim()) return true;
  if (!httpHeaders) return false;
  const entries = Array.isArray(httpHeaders)
    ? httpHeaders.map((row) => [row.key, row.value] as const)
    : Object.entries(httpHeaders);
  return entries.some(([k, v]) => (
    typeof v === 'string'
    && v.trim().length > 0
    && validateHttpHeaderEntry(k, v) === null
    && (k.toLowerCase() === 'authorization' || k.toLowerCase() === 'x-api-key')
  ));
}

/**
 * Strips protocol request endpoint suffixes (`/chat/completions`, `/responses`,
 * `/v1/messages`, `/messages`) while preserving user path prefixes and `/v1`.
 */
export function normalizeCcPresetBaseUrlForProtocol(
  rawBaseUrl: string,
  protocol: CcPresetProtocol,
): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const lowerPath = cleanPath.toLowerCase();
    let strippedPath = cleanPath;
    if (protocol === 'openai_compatible' && lowerPath.endsWith('/chat/completions')) {
      strippedPath = cleanPath.slice(0, -'/chat/completions'.length);
    } else if (protocol === 'openai_responses' && lowerPath.endsWith('/responses')) {
      strippedPath = cleanPath.slice(0, -'/responses'.length);
    } else if (protocol === 'anthropic') {
      if (lowerPath.endsWith('/v1/messages')) {
        strippedPath = cleanPath.slice(0, -'/v1/messages'.length);
      } else if (lowerPath.endsWith('/messages')) {
        strippedPath = cleanPath.slice(0, -'/messages'.length);
      }
    }
    parsed.pathname = strippedPath || '/';
    return parsed.search || parsed.hash ? parsed.toString() : parsed.toString().replace(/\/+$/, '');
  } catch {
    const noTrailing = trimmed.replace(/\/+$/, '');
    const lower = noTrailing.toLowerCase();
    if (protocol === 'openai_compatible' && lower.endsWith('/chat/completions')) {
      return noTrailing.slice(0, -'/chat/completions'.length).replace(/\/+$/, '');
    }
    if (protocol === 'openai_responses' && lower.endsWith('/responses')) {
      return noTrailing.slice(0, -'/responses'.length).replace(/\/+$/, '');
    }
    if (protocol === 'anthropic') {
      if (lower.endsWith('/v1/messages')) return noTrailing.slice(0, -'/v1/messages'.length).replace(/\/+$/, '');
      if (lower.endsWith('/messages')) return noTrailing.slice(0, -'/messages'.length).replace(/\/+$/, '');
    }
    return noTrailing;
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

export const BYOK_OCU_WEB_SEARCH_GUIDANCE = [
  'Web search for third-party API / BYOK sessions: when the current model or provider lacks a built-in web search tool, do NOT use curl/fetch to scrape search engines or claim web search is unavailable.',
  'Instead use IM.codes built-in local headless incognito OCU browser tools (`computer_use_call` with `machine="local"`):',
  '1) Open search URL directly with `tool="browser_open"`, `arguments={ url: "https://www.bing.com/search?q=<URL-encoded query>", headless: true }` (fallback to `"https://lite.duckduckgo.com/lite/?q=<URL-encoded query>"` when unreachable/blocked).',
  '2) Read results with `tool="browser_snapshot"` (`arguments={}`) or inspect links via `tool="browser_navigate"` (`arguments={ url: "..." }`).',
  '3) When multiple deterministic steps are known (e.g. fill + click + snapshot), batch them in one `tool="browser_batch"` call (`arguments={ steps: [{ tool: "browser_fill", arguments: { selector, value } }, { tool: "browser_click", arguments: { selector } }], returnSnapshotAfter: true }`) instead of separate `browser_fill` / `browser_click` / `browser_snapshot` calls. Never start `browser_batch` with `browser_wait_for(selector)` on a freshly opened/restarted `about:blank` page—run `browser_open` / `browser_navigate` to the target URL first (or place `browser_navigate` before `browser_wait_for` with sufficient `timeoutMs`).',
  '4) Close when finished with `tool="browser_close"` (`arguments={}`).',
].join('\n');

export function appendByokOcuWebSearchGuidance(initMessage?: string | null): string {
  const trimmed = initMessage?.trim();
  if (!trimmed) return BYOK_OCU_WEB_SEARCH_GUIDANCE;
  if (trimmed.includes(BYOK_OCU_WEB_SEARCH_GUIDANCE)) return trimmed;
  return `${trimmed}\n\n${BYOK_OCU_WEB_SEARCH_GUIDANCE}`;
}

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

export function isCodexCompatibleCcPreset(
  preset: Pick<CcPreset, 'env'> & Partial<Pick<CcPreset, 'authType' | 'wireApi'>>,
): boolean {
  return !(inferCcPresetAuthType(preset) === 'openai' && preset.wireApi === 'chat');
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
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const lowerPath = cleanPath.toLowerCase();
    if (lowerPath.endsWith('/anthropic')) {
      parsed.pathname = `${cleanPath.slice(0, -'/anthropic'.length)}/v1`;
    } else if (!lowerPath.endsWith('/v1') && !lowerPath.includes('/v1/')) {
      parsed.pathname = `${cleanPath}/v1`;
    } else {
      parsed.pathname = cleanPath || '/';
    }
    return parsed.search || parsed.hash ? parsed.toString() : parsed.toString().replace(/\/+$/, '');
  } catch {
    let url = trimmed.replace(/\/+$/, '');
    if (url.endsWith('/anthropic')) {
      url = `${url.slice(0, -'/anthropic'.length)}/v1`;
    } else if (!url.endsWith('/v1') && !url.includes('/v1/')) {
      url = `${url}/v1`;
    }
    return url;
  }
}

export function normalizeCodexProviderId(presetName: string): string {
  const clean = presetName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  const reserved = new Set(['responses', 'openai', 'amazon-bedrock', 'amazon-bedrock-runtime', 'ollama']);
  if (!clean || reserved.has(clean)) {
    return `custom_${clean || 'provider'}`;
  }
  return clean;
}

export function opencodeNpmPackageForProtocol(protocol: CcPresetProtocol): OpencodeNpmPackage {
  switch (protocol) {
    case 'anthropic':
      return '@ai-sdk/anthropic';
    case 'openai_compatible':
      return '@ai-sdk/openai-compatible';
    case 'openai_responses':
      return '@ai-sdk/openai';
  }
}

/**
 * OpenCode's `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`, and `@ai-sdk/openai`
 * all append only the leaf endpoint (`/messages`, `/chat/completions`, `/responses`)
 * onto `options.baseURL`. Normalize stored CC preset URLs by stripping trailing
 * leaf endpoints first and ensuring a `/v1` segment when no explicit `/v<digits>`
 * version segment exists in the URL path.
 */
export function normalizeOpencodeBaseUrl(rawUrl: string, protocol: CcPresetProtocol): string {
  const base = normalizeCcPresetBaseUrlForProtocol(rawUrl, protocol);
  if (!base) return '';
  try {
    const parsed = new URL(base);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (/\/v\d+(?:$|\/)/i.test(cleanPath)) {
      parsed.pathname = cleanPath || '/';
    } else {
      parsed.pathname = `${cleanPath}/v1`;
    }
    return parsed.search || parsed.hash ? parsed.toString() : parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}
