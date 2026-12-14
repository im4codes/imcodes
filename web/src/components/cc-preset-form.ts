import {
  CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE,
  DEFAULT_CC_PRESET_CONTEXT_WINDOW as DEFAULT_CC_PRESET_CONTEXT_WINDOW_VALUE,
  getCcPresetEffectiveModel,
  normalizeCcPresetBaseUrlForProtocol,
  normalizeCcPresetCodexSupportsSearchTool,
  normalizeCcPresetCodexToolMode,
  normalizeCcPresetContextWindow,
  normalizeCcPresetInitMessage,
  normalizeCcPresetModelCatalogUrl,
  sanitizeCcPresetHttpHeaders,
  validateHttpHeaderEntry,
} from '@shared/cc-presets.js';
import type { CcPreset, CcPresetAuthType, CcPresetCodexToolMode, CcPresetModelInfo, CcPresetProtocol, CcPresetWireApi } from '@shared/cc-presets.js';
import type { ProviderConfigImportResult } from '@shared/provider-config-import.js';

export function isCodexUnsupportedPresetError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { errorCode?: unknown; code?: unknown };
  return record.errorCode === CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE
    || record.code === CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE;
}

export function formatCodexPresetError(
  err: unknown,
  t: (key: string) => string,
  fallback: string,
): string {
  if (isCodexUnsupportedPresetError(err)) {
    return t('ccPreset.codexChatIncompatible');
  }
  return fallback;
}

export type CcPresetEntry = CcPreset;

export interface CcPresetDraft {
  name: string;
  authType: CcPresetAuthType;
  wireApi?: CcPresetWireApi;
  baseUrl: string;
  modelCatalogUrl?: string;
  reviewModel?: string;
  disableResponseStorage?: boolean;
  requiresOpenaiAuth?: boolean;
  codexToolMode?: CcPresetCodexToolMode;
  codexSupportsSearchTool?: boolean;
  token: string;
  model: string;
  contextWindow: string;
  customEnv: Array<{ key: string; value: string }>;
  httpHeaders?: Array<{ key: string; value: string }>;
  initMessage: string;
  availableModels: CcPresetModelInfo[];
}

export const DEFAULT_CC_PRESET_BASE_URL = 'https://api.minimax.io/anthropic';
export const DEFAULT_CC_PRESET_MODEL = 'MiniMax-M2.7';
export const DEFAULT_OPENAI_PRESET_BASE_URL = 'https://api.minimax.chat/v1';
export const DEFAULT_OPENAI_PRESET_MODEL = 'MiniMax-Text-01';
export const DEFAULT_CC_PRESET_CONTEXT_WINDOW = String(DEFAULT_CC_PRESET_CONTEXT_WINDOW_VALUE);

const DEFAULT_CC_PRESET_CUSTOM_ENV_TEMPLATE = Object.freeze([
  { key: 'API_TIMEOUT_MS', value: '3000000' },
  { key: 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', value: '1' },
]);

const INLINE_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_MODEL',
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_MODEL',
  'CLAUDE_CODE_ATTRIBUTION_HEADER',
]);

function cloneCustomEnv(items: ReadonlyArray<{ key: string; value: string }>): Array<{ key: string; value: string }> {
  return items.map((item) => ({ key: item.key, value: item.value }));
}

export function createDefaultCcPresetDraft(
  authType: CcPresetAuthType = 'anthropic',
  wireApi?: CcPresetWireApi,
): CcPresetDraft {
  const isOpenAi = authType === 'openai';
  return {
    name: '',
    authType,
    ...(isOpenAi ? { wireApi: wireApi ?? 'chat' } : {}),
    baseUrl: isOpenAi ? DEFAULT_OPENAI_PRESET_BASE_URL : DEFAULT_CC_PRESET_BASE_URL,
    modelCatalogUrl: '',
    token: '',
    model: isOpenAi ? DEFAULT_OPENAI_PRESET_MODEL : DEFAULT_CC_PRESET_MODEL,
    contextWindow: DEFAULT_CC_PRESET_CONTEXT_WINDOW,
    customEnv: cloneCustomEnv(DEFAULT_CC_PRESET_CUSTOM_ENV_TEMPLATE),
    httpHeaders: [],
    initMessage: '',
    availableModels: [],
  };
}

export function createCcPresetDraftFromPreset(preset: CcPresetEntry): CcPresetDraft {
  const authType: CcPresetAuthType = preset.authType
    ?? (preset.env.OPENAI_BASE_URL && !preset.env.ANTHROPIC_BASE_URL ? 'openai' : 'anthropic');
  const isOpenAi = authType === 'openai';
  const wireApi: CcPresetWireApi | undefined = isOpenAi
    ? (preset.wireApi === 'responses' || preset.wireApi === 'chat' ? preset.wireApi : undefined)
    : undefined;
  const defaultModel = isOpenAi ? DEFAULT_OPENAI_PRESET_MODEL : DEFAULT_CC_PRESET_MODEL;
  const effectiveModel = getCcPresetEffectiveModel(preset) ?? defaultModel;
  const effectiveContextWindow = normalizeCcPresetContextWindow(preset.contextWindow, effectiveModel);
  const defaultBaseUrl = isOpenAi ? DEFAULT_OPENAI_PRESET_BASE_URL : DEFAULT_CC_PRESET_BASE_URL;
  const baseUrl = isOpenAi
    ? (preset.env.OPENAI_BASE_URL ?? preset.env.ANTHROPIC_BASE_URL ?? defaultBaseUrl)
    : (preset.env.ANTHROPIC_BASE_URL ?? preset.env.OPENAI_BASE_URL ?? defaultBaseUrl);
  const token = isOpenAi
    ? (preset.env.OPENAI_API_KEY ?? preset.env.ANTHROPIC_API_KEY ?? preset.env.ANTHROPIC_AUTH_TOKEN ?? '')
    : (preset.env.ANTHROPIC_API_KEY ?? preset.env.ANTHROPIC_AUTH_TOKEN ?? preset.env.OPENAI_API_KEY ?? '');

  const codexToolMode = normalizeCcPresetCodexToolMode(preset.codexToolMode);
  const codexSupportsSearchTool = normalizeCcPresetCodexSupportsSearchTool(preset.codexSupportsSearchTool);

  return {
    name: preset.name,
    authType,
    ...(wireApi ? { wireApi } : {}),
    baseUrl,
    modelCatalogUrl: preset.modelCatalogUrl?.trim() ?? '',
    ...(preset.reviewModel?.trim() ? { reviewModel: preset.reviewModel.trim() } : {}),
    ...(typeof preset.disableResponseStorage === 'boolean'
      ? { disableResponseStorage: preset.disableResponseStorage }
      : {}),
    ...(typeof preset.requiresOpenaiAuth === 'boolean'
      ? { requiresOpenaiAuth: preset.requiresOpenaiAuth }
      : {}),
    ...(codexToolMode ? { codexToolMode } : {}),
    ...(codexSupportsSearchTool !== undefined ? { codexSupportsSearchTool } : {}),
    token,
    model: effectiveModel,
    contextWindow: effectiveContextWindow ? String(effectiveContextWindow) : DEFAULT_CC_PRESET_CONTEXT_WINDOW,
    customEnv: Object.entries(preset.env)
      .filter(([key]) => !INLINE_ENV_KEYS.has(key))
      .map(([key, value]) => ({ key, value })),
    httpHeaders: Object.entries(preset.httpHeaders ?? {}).map(([key, value]) => ({ key, value })),
    initMessage: normalizeCcPresetInitMessage(preset.initMessage) ?? '',
    availableModels: preset.availableModels ?? [],
  };
}

export function createCcPresetDraftFromImport(imported: ProviderConfigImportResult): CcPresetDraft {
  if (imported.sourceFormat === 'json' && imported.preset) {
    return createCcPresetDraftFromPreset(imported.preset);
  }
  const isOpenAi = imported.authType === 'openai';
  const defaultModel = isOpenAi ? DEFAULT_OPENAI_PRESET_MODEL : DEFAULT_CC_PRESET_MODEL;
  return {
    name: imported.name,
    authType: imported.authType,
    ...(isOpenAi && imported.wireApi ? { wireApi: imported.wireApi } : {}),
    baseUrl: imported.baseUrl,
    modelCatalogUrl: imported.modelCatalogUrl ?? '',
    ...(imported.reviewModel?.trim() ? { reviewModel: imported.reviewModel.trim() } : {}),
    ...(typeof imported.disableResponseStorage === 'boolean'
      ? { disableResponseStorage: imported.disableResponseStorage }
      : {}),
    ...(typeof imported.requiresOpenaiAuth === 'boolean'
      ? { requiresOpenaiAuth: imported.requiresOpenaiAuth }
      : {}),
    ...(normalizeCcPresetCodexToolMode(imported.codexToolMode)
      ? { codexToolMode: normalizeCcPresetCodexToolMode(imported.codexToolMode) }
      : {}),
    ...(normalizeCcPresetCodexSupportsSearchTool(imported.codexSupportsSearchTool) !== undefined
      ? { codexSupportsSearchTool: normalizeCcPresetCodexSupportsSearchTool(imported.codexSupportsSearchTool) }
      : {}),
    token: imported.apiKey,
    model: imported.model || defaultModel,
    contextWindow: imported.contextWindow ? String(imported.contextWindow) : DEFAULT_CC_PRESET_CONTEXT_WINDOW,
    customEnv: imported.customEnv
      ? cloneCustomEnv(imported.customEnv)
      : cloneCustomEnv(DEFAULT_CC_PRESET_CUSTOM_ENV_TEMPLATE),
    httpHeaders: Object.entries(imported.httpHeaders ?? {}).map(([key, value]) => ({ key, value })),
    initMessage: imported.initMessage ?? '',
    availableModels: imported.availableModels ?? [],
  };
}

export function validateDraftHttpHeaders(
  headers?: ReadonlyArray<{ key: string; value: string }>,
): string | null {
  for (const row of headers ?? []) {
    if (row.key.length === 0 && row.value.trim().length === 0) continue;
    const err = validateHttpHeaderEntry(row.key, row.value);
    if (err === 'empty_header_name') return 'ccPreset.errorHeaderMissingName';
    if (err === 'invalid_header_name') return 'ccPreset.errorHeaderName';
    if (err === 'forbidden_header') return 'ccPreset.errorHeaderForbidden';
    if (err === 'invalid_header_value') return 'ccPreset.errorHeaderValue';
  }
  return null;
}

export function buildCcPresetFromDraft(draft: CcPresetDraft): CcPresetEntry {
  const model = draft.model.trim();
  const authType = draft.authType ?? 'anthropic';
  const wireApi = authType === 'openai' && (draft.wireApi === 'chat' || draft.wireApi === 'responses')
    ? draft.wireApi
    : undefined;
  const activeProtocol: CcPresetProtocol = authType === 'openai'
    ? (wireApi === 'responses' ? 'openai_responses' : 'openai_compatible')
    : 'anthropic';
  const normalizedBaseUrl = normalizeCcPresetBaseUrlForProtocol(draft.baseUrl, activeProtocol);
  const env: Record<string, string> = {
    CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
  };
  if (authType === 'openai') {
    env.OPENAI_BASE_URL = normalizedBaseUrl;
    if (draft.token.trim()) env.OPENAI_API_KEY = draft.token.trim();
    if (model) env.OPENAI_MODEL = model;
  } else {
    env.ANTHROPIC_BASE_URL = normalizedBaseUrl;
    if (draft.token.trim()) env.ANTHROPIC_API_KEY = draft.token.trim();
    if (model) env.ANTHROPIC_MODEL = model;
  }
  for (const { key, value } of draft.customEnv) {
    if (key.trim()) env[key.trim()] = value;
  }

  const rawHeaders: Record<string, string> = {};
  for (const { key, value } of draft.httpHeaders ?? []) {
    if (key || value.trim()) rawHeaders[key] = value;
  }
  const httpHeaders = sanitizeCcPresetHttpHeaders(rawHeaders);
  const modelCatalogUrl = normalizeCcPresetModelCatalogUrl(draft.modelCatalogUrl);
  const reviewModel = draft.reviewModel?.trim() || undefined;
  const codexToolMode = normalizeCcPresetCodexToolMode(draft.codexToolMode);
  const codexSupportsSearchTool = normalizeCcPresetCodexSupportsSearchTool(draft.codexSupportsSearchTool);

  const preset: CcPresetEntry = {
    name: draft.name.trim(),
    env,
    transportMode: 'qwen-compatible-api',
    authType,
    ...(wireApi ? { wireApi } : {}),
    ...(httpHeaders ? { httpHeaders } : {}),
    ...(modelCatalogUrl ? { modelCatalogUrl } : {}),
    ...(reviewModel ? { reviewModel } : {}),
    ...(typeof draft.disableResponseStorage === 'boolean'
      ? { disableResponseStorage: draft.disableResponseStorage }
      : {}),
    ...(typeof draft.requiresOpenaiAuth === 'boolean'
      ? { requiresOpenaiAuth: draft.requiresOpenaiAuth }
      : {}),
    ...(codexToolMode ? { codexToolMode } : {}),
    ...(codexSupportsSearchTool !== undefined ? { codexSupportsSearchTool } : {}),
  };
  const contextWindow = parseInt(draft.contextWindow, 10);
  if (contextWindow) preset.contextWindow = contextWindow;
  const initMessage = normalizeCcPresetInitMessage(draft.initMessage);
  if (initMessage) preset.initMessage = initMessage;
  if (draft.availableModels.length > 0) preset.availableModels = draft.availableModels;
  if (model) preset.defaultModel = model;
  return preset;
}
