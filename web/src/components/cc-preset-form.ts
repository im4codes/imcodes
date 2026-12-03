import {
  DEFAULT_CC_PRESET_CONTEXT_WINDOW as DEFAULT_CC_PRESET_CONTEXT_WINDOW_VALUE,
  getCcPresetEffectiveModel,
  normalizeCcPresetContextWindow,
  normalizeCcPresetInitMessage,
  normalizeCcPresetModelCatalogUrl,
  sanitizeCcPresetHttpHeaders,
  validateHttpHeaderEntry,
} from '@shared/cc-presets.js';
import type { CcPreset, CcPresetAuthType, CcPresetModelInfo, CcPresetWireApi } from '@shared/cc-presets.js';
import type { ProviderConfigImportResult } from '@shared/provider-config-import.js';

export type CcPresetEntry = CcPreset;

export interface CcPresetDraft {
  name: string;
  authType: CcPresetAuthType;
  wireApi?: CcPresetWireApi;
  baseUrl: string;
  modelCatalogUrl?: string;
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

  return {
    name: preset.name,
    authType,
    ...(wireApi ? { wireApi } : {}),
    baseUrl,
    modelCatalogUrl: preset.modelCatalogUrl?.trim() ?? '',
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
    const trimmedKey = row.key.trim();
    if (!trimmedKey && !row.value.trim()) continue;
    const err = validateHttpHeaderEntry(trimmedKey, row.value);
    if (err) return err;
  }
  return null;
}

export function buildCcPresetFromDraft(draft: CcPresetDraft): CcPresetEntry {
  const model = draft.model.trim();
  const authType = draft.authType ?? 'anthropic';
  const env: Record<string, string> = {
    CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
  };
  if (authType === 'openai') {
    env.OPENAI_BASE_URL = draft.baseUrl.trim();
    if (draft.token.trim()) env.OPENAI_API_KEY = draft.token.trim();
    if (model) env.OPENAI_MODEL = model;
  } else {
    env.ANTHROPIC_BASE_URL = draft.baseUrl.trim();
    if (draft.token.trim()) env.ANTHROPIC_API_KEY = draft.token.trim();
    if (model) env.ANTHROPIC_MODEL = model;
  }
  for (const { key, value } of draft.customEnv) {
    if (key.trim()) env[key.trim()] = value;
  }

  const wireApi = authType === 'openai' && (draft.wireApi === 'chat' || draft.wireApi === 'responses')
    ? draft.wireApi
    : undefined;
  const rawHeaders: Record<string, string> = {};
  for (const { key, value } of draft.httpHeaders ?? []) {
    if (key.trim()) rawHeaders[key.trim()] = value;
  }
  const httpHeaders = sanitizeCcPresetHttpHeaders(rawHeaders);
  const modelCatalogUrl = normalizeCcPresetModelCatalogUrl(draft.modelCatalogUrl);

  const preset: CcPresetEntry = {
    name: draft.name.trim(),
    env,
    transportMode: 'qwen-compatible-api',
    authType,
    ...(wireApi ? { wireApi } : {}),
    ...(httpHeaders ? { httpHeaders } : {}),
    ...(modelCatalogUrl ? { modelCatalogUrl } : {}),
  };
  const contextWindow = parseInt(draft.contextWindow, 10);
  if (contextWindow) preset.contextWindow = contextWindow;
  const initMessage = normalizeCcPresetInitMessage(draft.initMessage);
  if (initMessage) preset.initMessage = initMessage;
  if (draft.availableModels.length > 0) preset.availableModels = draft.availableModels;
  if (model) preset.defaultModel = model;
  return preset;
}
