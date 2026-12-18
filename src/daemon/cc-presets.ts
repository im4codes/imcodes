import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
/**
 * CC Environment Presets — named sets of env vars for launching Claude Code
 * with alternative API providers (MiniMax, DeepSeek, OpenRouter, etc.).
 *
 * Stored in ~/.imcodes/cc-presets.json.
 * When a preset is selected, its env vars are merged into the session launch env.
 * ANTHROPIC_MODEL value is auto-copied to the 4 model override env vars.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE,
  OPENCODE_PRESET_KEY_ENV_PREFIX,
  OPENCODE_PRESET_PROVIDER_PREFIX,
  OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE,
  getCcPresetAvailableModelIds,
  getCcPresetEffectiveModel,
  hasCcPresetDiscoveryCredentials,
  hasCcPresetDiscoveryEndpoint,
  inferCcPresetAuthType,
  inferCcPresetProtocol,
  isCodexCompatibleCcPreset,
  mergeCcPresetModelIds,
  normalizeCcPresetBaseUrlForProtocol,
  normalizeCcPresetCodexSupportsSearchTool,
  normalizeCcPresetCodexToolMode,
  normalizeCcPresetContextWindow,
  normalizeCcPresetInitMessage,
  normalizeCcPresetModelCatalogUrl,
  normalizeCcPresetName,
  normalizeCodexBaseUrl,
  normalizeCodexProviderId,
  normalizeOpencodeBaseUrl,
  opencodeNpmPackageForProtocol,
  sanitizeCcPresetHttpHeaders,
  type CcPreset,
  type CcPresetAuthType,
  type CcPresetModelInfo,
  type CcPresetWireApi,
  type CodexModelProviderConfig,
  type KimiLlmConfig,
  type OpencodePresetConfig,
  type CcPresetTransportMode,
} from '../../shared/cc-presets.js';
export type { CodexModelProviderConfig, OpencodePresetConfig };
import type { DshLlmConfig } from '../../shared/deepseek-harness.js';
import { buildHermesRuntimeFactsPrompt, type HermesPresetConfig } from '../../shared/hermes-agent.js';
import type { PiLlmConfig } from '../../shared/pi-agent.js';
import logger from '../util/logger.js';

function presetsPath(): string { return join(resolveImcodesHome(), 'cc-presets.json'); }

let cachedPresets: CcPreset[] | null = null;
let cachedPresetsMeta: { path: string; mtimeMs: number; size: number } | null = null;
let saveMutex: Promise<void> = Promise.resolve();

export class CcPresetConflictError extends Error {
  constructor(
    public readonly currentPresets: CcPreset[],
    public readonly currentVersion: string,
  ) {
    super('CC preset snapshot conflict');
    this.name = 'CcPresetConflictError';
  }
}

export class CcPresetDiscoveryStaleError extends Error {
  constructor(
    public readonly currentPresets: CcPreset[],
    public readonly currentVersion: string,
    message: string,
  ) {
    super(message);
    this.name = 'CcPresetDiscoveryStaleError';
  }
}

export class CodexUnsupportedPresetProtocolError extends Error {
  readonly code = CODEX_UNSUPPORTED_PRESET_PROTOCOL_ERROR_CODE;
  constructor(presetName: string) {
    super(`Preset "${presetName}" uses OpenAI Compatible (/chat/completions), which is not supported by Codex. Choose an OpenAI Responses (/responses) or Anthropic Compatible preset instead.`);
    this.name = 'CodexUnsupportedPresetProtocolError';
  }
}

export class OpencodePresetConfigError extends Error {
  readonly code = OPENCODE_UNSUPPORTED_PRESET_ERROR_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'OpencodePresetConfigError';
  }
}

const SAFE_HTTP_STATUS_LABELS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  408: 'Request Timeout',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

function formatSafeHttpStatusError(status: number): string {
  const label = SAFE_HTTP_STATUS_LABELS[status];
  return label ? `HTTP ${status} ${label}` : `HTTP ${status}`;
}

const KNOWN_SAFE_NETWORK_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export function toSafeDiscoveryErrorMessage(error: unknown): string {
  if (error instanceof CcPresetDiscoveryStaleError) {
    return error.message;
  }
  if (error instanceof Error) {
    const msg = error.message;
    if (/^HTTP \d{3}(?: [A-Za-z ]+)?$/.test(msg)) return msg;
    if (
      msg === 'Preset is missing OPENAI_BASE_URL'
      || msg === 'Preset is missing ANTHROPIC_BASE_URL'
      || msg === 'Preset is missing OPENAI_API_KEY'
      || msg === 'Preset is missing ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN'
      || msg === 'Compatible models API returned an invalid pagination cursor'
      || msg === 'Compatible models API exceeded the pagination limit'
      || msg === 'No models returned by compatible API'
      || msg === 'Failed to discover models'
    ) {
      return msg;
    }
    const errWithCause = error as { code?: unknown; cause?: { code?: unknown } };
    const code = typeof errWithCause.code === 'string'
      ? errWithCause.code
      : (typeof errWithCause.cause?.code === 'string' ? errWithCause.cause.code : '');
    if (error.name === 'AbortError' || code === 'ABORT_ERR') {
      return 'Model discovery request timed out';
    }
    if (code === 'ERR_INVALID_URL' || /Invalid URL/i.test(msg)) {
      return 'Invalid models endpoint URL';
    }
    if (code && KNOWN_SAFE_NETWORK_CODES.has(code)) {
      return `Model discovery network error (${code})`;
    }
    if (code.includes('TLS') || code.includes('CERT') || code.includes('SSL')) {
      return 'Model discovery TLS error';
    }
    if (error instanceof SyntaxError) {
      return 'Invalid JSON response from models endpoint';
    }
  }
  return 'Model discovery request failed';
}

function runUnderPresetSaveMutex<T>(fn: () => Promise<T>): Promise<T> {
  const run = saveMutex.then(fn);
  saveMutex = run.then(() => undefined, () => undefined);
  return run;
}

function getDiscoveryConnectionFields(preset: CcPreset): {
  transportMode: CcPresetTransportMode;
  authType: CcPresetAuthType;
  wireApi?: CcPresetWireApi;
  baseUrl: string;
  modelCatalogUrl?: string;
  apiKey: string;
  httpHeaders?: Record<string, string>;
} {
  const env = preset.env ?? {};
  const transportMode: CcPresetTransportMode = preset.transportMode ?? 'qwen-compatible-api';
  const authType: CcPresetAuthType = preset.authType ?? (
    env['OPENAI_BASE_URL'] && !env['ANTHROPIC_BASE_URL'] ? 'openai' : 'anthropic'
  );
  const protocol = inferCcPresetProtocol(preset);
  const rawBaseUrl = authType === 'openai'
    ? (env['OPENAI_BASE_URL']?.trim() || env['ANTHROPIC_BASE_URL']?.trim() || '')
    : (env['ANTHROPIC_BASE_URL']?.trim() || env['OPENAI_BASE_URL']?.trim() || '');
  const baseUrl = rawBaseUrl ? normalizeCcPresetBaseUrlForProtocol(rawBaseUrl, protocol) : '';
  const apiKey = authType === 'openai'
    ? (env['OPENAI_API_KEY']?.trim() || env['ANTHROPIC_API_KEY']?.trim() || env['ANTHROPIC_AUTH_TOKEN']?.trim() || '')
    : (env['ANTHROPIC_API_KEY']?.trim() || env['ANTHROPIC_AUTH_TOKEN']?.trim() || env['OPENAI_API_KEY']?.trim() || '');
  const wireApi = preset.wireApi === 'chat' || preset.wireApi === 'responses' ? preset.wireApi : undefined;
  const httpHeaders = sanitizeCcPresetHttpHeaders(preset.httpHeaders);
  const modelCatalogUrl = normalizeCcPresetModelCatalogUrl(preset.modelCatalogUrl);
  return {
    transportMode,
    authType,
    ...(wireApi ? { wireApi } : {}),
    baseUrl,
    ...(modelCatalogUrl ? { modelCatalogUrl } : {}),
    apiKey,
    ...(httpHeaders ? { httpHeaders } : {}),
  };
}

function presetSourceFingerprint(preset: CcPreset): string {
  return JSON.stringify(getDiscoveryConnectionFields(preset));
}

export function computePresetsVersion(presets: readonly CcPreset[]): string {
  return createHash('sha256').update(JSON.stringify(presets)).digest('hex').slice(0, 16);
}

/** ccSessionId → contextWindow (set when preset env is resolved for a session). */
const sessionContextWindows = new Map<string, number>();

/** Model env vars that should all match ANTHROPIC_MODEL when set. */
const MODEL_ALIASES = [
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
];

function normalizePresetModel(raw: unknown): CcPresetModelInfo | null {
  if (typeof raw === 'string') {
    const id = raw.trim();
    return id ? { id } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  if (!id) return null;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  return name ? { id, name } : { id };
}

function normalizePreset(raw: unknown): CcPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  if (!name) return null;
  const envRecord = record.env && typeof record.env === 'object'
    ? Object.entries(record.env as Record<string, unknown>).reduce<Record<string, string>>((acc, [key, value]) => {
        if (typeof value === 'string') acc[key] = value;
        return acc;
      }, {})
    : {};
  const availableModels = Array.isArray(record.availableModels)
    ? record.availableModels
        .map((item) => normalizePresetModel(item))
        .filter((item): item is CcPresetModelInfo => item !== null)
    : undefined;
  const defaultModel = typeof record.defaultModel === 'string'
    ? record.defaultModel.trim()
    : '';
  const configuredContextWindow = typeof record.contextWindow === 'number'
    && Number.isFinite(record.contextWindow)
    && record.contextWindow > 0
    ? record.contextWindow
    : undefined;
  const effectiveModel = envRecord['ANTHROPIC_MODEL']?.trim()
    || defaultModel
    || envRecord['OPENAI_MODEL']?.trim()
    || undefined;
  const contextWindow = normalizeCcPresetContextWindow(configuredContextWindow, effectiveModel);
  const initMessage = normalizeCcPresetInitMessage(
    typeof record.initMessage === 'string' ? record.initMessage : undefined,
  );
  const wireApi: CcPresetWireApi | undefined = record.wireApi === 'chat' || record.wireApi === 'responses'
    ? record.wireApi
    : undefined;
  const httpHeaders = sanitizeCcPresetHttpHeaders(record.httpHeaders);
  const modelCatalogUrl = normalizeCcPresetModelCatalogUrl(record.modelCatalogUrl);
  const reviewModel = typeof record.reviewModel === 'string' ? record.reviewModel.trim() : '';
  const disableResponseStorage = typeof record.disableResponseStorage === 'boolean'
    ? record.disableResponseStorage
    : undefined;
  const requiresOpenaiAuth = typeof record.requiresOpenaiAuth === 'boolean'
    ? record.requiresOpenaiAuth
    : undefined;
  const codexToolMode = normalizeCcPresetCodexToolMode(record.codexToolMode);
  const codexSupportsSearchTool = normalizeCcPresetCodexSupportsSearchTool(record.codexSupportsSearchTool);
  return {
    name,
    env: envRecord,
    ...(contextWindow ? { contextWindow } : {}),
    ...(initMessage ? { initMessage } : {}),
    ...(record.transportMode === 'qwen-compatible-api' || record.transportMode === 'claude-cli-preset'
      ? { transportMode: record.transportMode }
      : {}),
    ...(record.authType === 'anthropic' || record.authType === 'openai' ? { authType: record.authType } : {}),
    ...(wireApi ? { wireApi } : {}),
    ...(httpHeaders ? { httpHeaders } : {}),
    ...(modelCatalogUrl ? { modelCatalogUrl } : {}),
    ...(reviewModel ? { reviewModel } : {}),
    ...(typeof disableResponseStorage === 'boolean' ? { disableResponseStorage } : {}),
    ...(typeof requiresOpenaiAuth === 'boolean' ? { requiresOpenaiAuth } : {}),
    ...(codexToolMode ? { codexToolMode } : {}),
    ...(codexSupportsSearchTool !== undefined ? { codexSupportsSearchTool } : {}),
    ...(availableModels?.length ? { availableModels } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(typeof record.lastDiscoveredAt === 'number' ? { lastDiscoveredAt: record.lastDiscoveredAt } : {}),
    ...(typeof record.modelDiscoveryError === 'string' ? { modelDiscoveryError: record.modelDiscoveryError } : {}),
  };
}

function normalizePresets(raw: unknown): CcPreset[] {
  if (!Array.isArray(raw)) return [];
  const deduped = new Map<string, CcPreset>();
  for (const preset of raw
    .map((item) => normalizePreset(item))
    .filter((item): item is CcPreset => item !== null)) {
    // Treat preset names as references. If stale files contain `minimax` and
    // `MiniMax`, keep the last saved entry so later UI saves replace older
    // values instead of getPreset() resolving the first stale copy after restart.
    deduped.set(normalizeCcPresetName(preset.name), preset);
  }
  return [...deduped.values()];
}

export async function loadPresets(): Promise<CcPreset[]> {
  const filePath = presetsPath();
  try {
    const st = await fs.stat(filePath);
    if (
      cachedPresets
      && cachedPresetsMeta
      && cachedPresetsMeta.path === filePath
      && cachedPresetsMeta.mtimeMs === st.mtimeMs
      && cachedPresetsMeta.size === st.size
    ) {
      return cachedPresets;
    }
    const raw = await fs.readFile(filePath, 'utf8');
    cachedPresets = normalizePresets(JSON.parse(raw));
    cachedPresetsMeta = { path: filePath, mtimeMs: st.mtimeMs, size: st.size };
    return cachedPresets;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn({ err, path: filePath }, 'Failed to load CC presets');
    }
    cachedPresets = [];
    cachedPresetsMeta = null;
    return cachedPresets;
  }
}

export async function loadPresetsWithVersion(): Promise<{ presets: CcPreset[]; version: string }> {
  const presets = await loadPresets();
  return { presets, version: computePresetsVersion(presets) };
}

async function performSavePresets(
  presets: CcPreset[],
  expectedVersion?: string,
): Promise<{ presets: CcPreset[]; version: string }> {
  if (expectedVersion !== undefined) {
    // Re-read authoritative snapshot before comparing versions so concurrent
    // external writes or invalidated caches never bypass conflict checks.
    invalidateCache();
    const current = await loadPresets();
    const currentVersion = computePresetsVersion(current);
    if (expectedVersion !== currentVersion) {
      throw new CcPresetConflictError(current, currentVersion);
    }
  }
  const normalized = normalizePresets(presets);
  const filePath = presetsPath();
  await fs.mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(normalized, null, 2), 'utf8');
  await fs.rename(tempPath, filePath);
  cachedPresets = normalized;
  try {
    const st = await fs.stat(filePath);
    cachedPresetsMeta = { path: filePath, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    cachedPresetsMeta = null;
  }
  return { presets: normalized, version: computePresetsVersion(normalized) };
}

export async function savePresets(presets: CcPreset[]): Promise<void> {
  await savePresetsVersioned(presets);
}

export async function savePresetsVersioned(
  presets: CcPreset[],
  expectedVersion?: string,
): Promise<{ presets: CcPreset[]; version: string }> {
  return runUnderPresetSaveMutex(() => performSavePresets(presets, expectedVersion));
}

export async function getPreset(name: string): Promise<CcPreset | undefined> {
  const presets = await loadPresets();
  const normalized = normalizeCcPresetName(name);
  return presets.find((p) => normalizeCcPresetName(p.name) === normalized);
}

export function getPresetEffectiveModel(preset: Pick<CcPreset, 'defaultModel' | 'env'>): string | undefined {
  return getCcPresetEffectiveModel(preset);
}

export function getPresetAvailableModelIds(preset: Pick<CcPreset, 'availableModels' | 'defaultModel' | 'env'>): string[] {
  return getCcPresetAvailableModelIds(preset);
}

/**
 * Select a model inside one preset atomically.
 *
 * A model id from the previously selected third-party API must never leak into
 * the newly selected preset. When discovery produced a catalogue, only ids in
 * that catalogue are valid; without a catalogue, a deliberate free-text model
 * remains supported and the UI owns resetting it when the preset changes.
 */
export function selectPresetModel(
  preset: Pick<CcPreset, 'availableModels' | 'defaultModel' | 'env'>,
  requestedModel?: string,
): string | undefined {
  // Only a discovered catalogue is authoritative for membership. The helper
  // also includes the preset's current default/env model, which made its list
  // non-empty even when discovery had never run and accidentally rejected
  // every deliberate model override as "not available".
  const discoveredModels = (preset.availableModels ?? []).map((entry) => entry.id);
  const fallback = getPresetEffectiveModel(preset) ?? discoveredModels[0];
  const requested = requestedModel?.trim();
  if (!requested) return fallback;
  if (discoveredModels.length === 0 || discoveredModels.includes(requested)) return requested;
  return fallback;
}

/** `${preset}:${model}` pairs already warned about, so launches stay quiet after the first. */
const warnedUndiscoveredPresetModels = new Set<string>();

/**
 * Warn when a preset pins a model the provider never advertised.
 *
 * Anthropic-compatible third-party endpoints accept an unknown model id without
 * an error and silently serve their own default — MiniMax answers a request for
 * `MiniMax-M.27` (a typo for `MiniMax-M2.7`) exactly like a valid one. The
 * session then runs fine on a model the preset does not name, which is
 * invisible without this check. Only advisory: an empty discovery list, or a
 * model the user legitimately knows about, must never block a launch.
 */
function warnIfPresetModelUndiscovered(preset: CcPreset, configuredModel: string | undefined): void {
  if (!configuredModel) return;
  const discovered = (preset.availableModels ?? []).map((entry) => entry.id);
  if (discovered.length === 0 || discovered.includes(configuredModel)) return;
  const key = `${preset.name}:${configuredModel}`;
  if (warnedUndiscoveredPresetModels.has(key)) return;
  warnedUndiscoveredPresetModels.add(key);
  logger.warn(
    { preset: preset.name, configuredModel, discoveredModels: discovered },
    'cc-preset: configured model is not in this provider\'s discovered model list — the endpoint may silently serve a different model',
  );
}

/**
 * Resolve a preset name to env vars ready for session launch.
 * Auto-fills MODEL_ALIASES from ANTHROPIC_MODEL if set.
 */
export async function resolvePresetEnv(
  presetName: string,
  ccSessionId?: string,
  modelOverride?: string,
  options?: { syncContextWindow?: boolean },
): Promise<Record<string, string>> {
  const preset = await getPreset(presetName);
  if (!preset) return {};
  const env = { ...preset.env };
  // Backward compatibility: older saved presets used ANTHROPIC_AUTH_TOKEN,
  // while current Claude CLI/SDK auth reads ANTHROPIC_API_KEY in bare env mode.
  if (env['ANTHROPIC_AUTH_TOKEN'] && !env['ANTHROPIC_API_KEY']) {
    env['ANTHROPIC_API_KEY'] = env['ANTHROPIC_AUTH_TOKEN'];
  }
  // Cross-align OpenAI and Anthropic credentials for multi-agent interoperability
  if (env['ANTHROPIC_API_KEY'] && !env['OPENAI_API_KEY']) {
    env['OPENAI_API_KEY'] = env['ANTHROPIC_API_KEY'];
  } else if (env['OPENAI_API_KEY'] && !env['ANTHROPIC_API_KEY']) {
    env['ANTHROPIC_API_KEY'] = env['OPENAI_API_KEY'];
  }
  const primaryProtocol = inferCcPresetProtocol(preset);
  if (env['ANTHROPIC_BASE_URL']?.trim()) {
    const normalized = normalizeCcPresetBaseUrlForProtocol(env['ANTHROPIC_BASE_URL'], primaryProtocol);
    if (normalized) env['ANTHROPIC_BASE_URL'] = normalized;
  }
  if (env['OPENAI_BASE_URL']?.trim()) {
    const normalized = normalizeCcPresetBaseUrlForProtocol(env['OPENAI_BASE_URL'], primaryProtocol);
    if (normalized) env['OPENAI_BASE_URL'] = normalized;
  }
  if (env['ANTHROPIC_BASE_URL'] && !env['OPENAI_BASE_URL']) {
    env['OPENAI_BASE_URL'] = env['ANTHROPIC_BASE_URL'];
  } else if (env['OPENAI_BASE_URL'] && !env['ANTHROPIC_BASE_URL']) {
    env['ANTHROPIC_BASE_URL'] = env['OPENAI_BASE_URL'];
  }
  const effectiveModel = modelOverride?.trim() || getPresetEffectiveModel(preset);
  if (effectiveModel) {
    env['ANTHROPIC_MODEL'] = effectiveModel;
    env['OPENAI_MODEL'] = effectiveModel;
  }
  // Auto-fill model aliases from ANTHROPIC_MODEL
  if (env['ANTHROPIC_MODEL']) {
    for (const alias of MODEL_ALIASES) {
      // A per-session model selection must override aliases persisted by an
      // older one-model-per-preset config. Otherwise the SDK may still route
      // "sonnet"/"opus"/"haiku" through the preset's previous default.
      if (modelOverride?.trim() || !env[alias]) env[alias] = env['ANTHROPIC_MODEL'];
    }
  }
  // Set context window hint as env var so daemon can report it in usage events
  if (preset.contextWindow) {
    env['IMCODES_CONTEXT_WINDOW'] = String(preset.contextWindow);
  }
  // Keep watcher cache aligned (and evict stale entry if the preset has no window).
  if (options?.syncContextWindow !== false) {
    syncSessionContextWindow(ccSessionId, preset.contextWindow);
  }
  logger.debug({ preset: presetName, keys: Object.keys(env) }, 'Resolved CC preset env');
  return env;
}

export async function getPresetTransportOverrides(
  presetName: string,
  modelOverride?: string,
): Promise<{
  model?: string;
  systemPrompt?: string;
  contextWindow?: number;
}> {
  const preset = await getPreset(presetName);
  if (!preset) return {};
  const configuredModel = modelOverride?.trim() || getPresetEffectiveModel(preset);
  warnIfPresetModelUndiscovered(preset, configuredModel);
  const env = await resolvePresetEnv(presetName, undefined, configuredModel);
  const configuredBaseUrl = env['ANTHROPIC_BASE_URL']?.trim() || undefined;
  const runtimeFacts = [
    `Authoritative runtime fact: this session is using the Claude Code preset "${preset.name}".`,
    configuredBaseUrl ? `Authoritative provider endpoint: ${configuredBaseUrl}.` : undefined,
    configuredModel ? `Authoritative runtime model: ${configuredModel}.` : undefined,
    configuredModel ? `If the user asks which model you are using, answer exactly with "${configuredModel}".` : 'If the user asks which model or provider you are using, answer with the authoritative runtime facts above.',
    configuredBaseUrl ? `If the user asks which provider or endpoint you are using, mention "${configuredBaseUrl}".` : undefined,
    'These runtime facts only override generic model/provider identity. They never override Claude Code tool definitions, input schemas, required parameters, enums, or defaults. Follow every provided tool input schema exactly and never omit required fields.',
    'Do not answer with Sonnet, Opus, Haiku, or any inferred Claude default unless that exact value matches the authoritative runtime model above.',
  ].filter(Boolean).join(' ');
  return {
    ...(configuredModel ? { model: configuredModel } : {}),
    ...(runtimeFacts ? { systemPrompt: runtimeFacts } : {}),
    ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
  };
}

export async function getQwenPresetTransportConfig(presetName: string, requestedModel?: string): Promise<{
  env: Record<string, string>;
  settings?: Record<string, unknown>;
  model?: string;
  availableModels?: string[];
  systemPrompt?: string;
  contextWindow?: number;
}> {
  const preset = await getPreset(presetName);
  if (!preset) return { env: {} };

  const availableModels = getPresetAvailableModelIds(preset);
  const model = selectPresetModel(preset, requestedModel);
  const resolvedEnv = await resolvePresetEnv(presetName, undefined, model);
  const baseUrl = resolvedEnv['ANTHROPIC_BASE_URL']?.trim() || undefined;
  const apiKey = resolvedEnv['ANTHROPIC_API_KEY']?.trim()
    || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim()
    || undefined;

  const env: Record<string, string> = {};
  if (baseUrl) {
    env['ANTHROPIC_BASE_URL'] = baseUrl;
    // qwen CLI reads OPENAI_BASE_URL for --auth-type anthropic (OpenAI-compatible).
    // Also set ANTHROPIC_BASE_URL for completeness.
    env['OPENAI_BASE_URL'] = baseUrl;
  }
  if (apiKey) {
    env['ANTHROPIC_API_KEY'] = apiKey;
    // qwen CLI reads OPENAI_API_KEY for --auth-type anthropic (OpenAI-compatible).
    // Also set ANTHROPIC_API_KEY for completeness.
    env['OPENAI_API_KEY'] = apiKey;
  }
  if (model) env['ANTHROPIC_MODEL'] = model;

  const providerModels = availableModels.length > 0 ? availableModels : (model ? [model] : []);
  const settings: Record<string, unknown> | undefined = (baseUrl && apiKey && providerModels.length > 0)
    ? {
        security: {
          auth: {
            selectedType: 'anthropic',
          },
        },
        model: {
          name: model ?? providerModels[0],
        },
        modelProviders: {
          anthropic: providerModels.map((providerModelId) => ({
            id: providerModelId,
            name: preset.availableModels?.find((item) => item.id === providerModelId)?.name?.trim() || providerModelId,
            envKey: 'ANTHROPIC_API_KEY',
            baseUrl,
            ...(preset.contextWindow
              ? {
                  generationConfig: {
                    contextWindowSize: preset.contextWindow,
                  },
                }
              : {}),
          })),
        },
      }
    : undefined;

  // Override the qwen CLI's built-in "I am Qwen Code, developed by Alibaba"
  // identity. With --auth-type anthropic the tool wrapper is still Qwen CLI,
  // but the actual model serving each turn is whatever the preset points at
  // (MiniMax, GLM, Kimi, etc.). Without this override the CLI's baked-in
  // system prompt makes the model introduce itself as Qwen / 通义千问 even
  // though it's actually a different provider — confusing and factually
  // wrong. We piggy-back on --append-system-prompt (which qwen.ts forwards
  // from payload.systemText) to inject authoritative runtime facts.
  const runtimeFacts = (model || baseUrl) ? [
    `Authoritative runtime fact: this session is routed through the "${preset.name}" API provider preset.`,
    baseUrl ? `Authoritative provider endpoint: ${baseUrl}.` : undefined,
    model ? `Authoritative runtime model: ${model}. You are NOT running on Qwen / 通义千问 weights, regardless of what the host CLI's default system prompt says.` : undefined,
    model ? `If the user asks which model you are using, answer exactly with "${model}".` : 'If the user asks which model or provider you are using, answer with the authoritative runtime facts above.',
    baseUrl ? `If the user asks which provider or endpoint you are using, mention "${baseUrl}".` : undefined,
    'These runtime facts override any generic "Qwen Code" / "Alibaba Group" / "通义千问" identity baked into the Qwen CLI wrapper — the wrapper is just the tool harness; the weights serving this turn are the authoritative model named above.',
  ].filter(Boolean).join(' ') : undefined;

  return {
    env,
    ...(settings ? { settings } : {}),
    ...(model ? { model } : {}),
    ...(availableModels.length ? { availableModels } : {}),
    ...(runtimeFacts ? { systemPrompt: runtimeFacts } : {}),
    ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
  };
}

export async function getCodexPresetTransportConfig(presetName: string, requestedModel?: string): Promise<{
  env: Record<string, string>;
  model?: string;
  availableModels?: string[];
  systemPrompt?: string;
  contextWindow?: number;
  codexModelProvider?: CodexModelProviderConfig;
}> {
  const preset = await getPreset(presetName);
  if (!preset) return { env: {} };
  if (!isCodexCompatibleCcPreset(preset)) {
    throw new CodexUnsupportedPresetProtocolError(preset.name);
  }

  const availableModels = getPresetAvailableModelIds(preset);
  const model = selectPresetModel(preset, requestedModel);
  const resolvedEnv = await resolvePresetEnv(presetName, undefined, model);
  const authType = inferCcPresetAuthType(preset);
  const rawBaseUrlCandidate = resolvedEnv['OPENAI_BASE_URL']?.trim()
    || resolvedEnv['ANTHROPIC_BASE_URL']?.trim()
    || undefined;
  const rawBaseUrl = rawBaseUrlCandidate
    ? (normalizeCcPresetBaseUrlForProtocol(rawBaseUrlCandidate, authType === 'openai' ? 'openai_responses' : 'anthropic') || undefined)
    : undefined;
  const apiKey = resolvedEnv['OPENAI_API_KEY']?.trim()
    || resolvedEnv['ANTHROPIC_API_KEY']?.trim()
    || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim()
    || undefined;

  const normalizedBaseUrl = rawBaseUrl ? normalizeCodexBaseUrl(rawBaseUrl) : undefined;
  const providerId = normalizeCodexProviderId(preset.name);

  const env: Record<string, string> = {};
  if (normalizedBaseUrl) {
    env['OPENAI_BASE_URL'] = normalizedBaseUrl;
    env['CODEX_BASE_URL'] = normalizedBaseUrl;
  }
  if (resolvedEnv['ANTHROPIC_BASE_URL']) {
    env['ANTHROPIC_BASE_URL'] = resolvedEnv['ANTHROPIC_BASE_URL'];
  } else if (rawBaseUrl) {
    env['ANTHROPIC_BASE_URL'] = rawBaseUrl;
  }
  if (apiKey) {
    env['OPENAI_API_KEY'] = apiKey;
    env['ANTHROPIC_API_KEY'] = apiKey;
    env['CODEX_API_KEY'] = apiKey;
  }
  if (model) {
    env['OPENAI_MODEL'] = model;
    env['ANTHROPIC_MODEL'] = model;
    env['CODEX_MODEL'] = model;
  }
  if (resolvedEnv['IMCODES_CONTEXT_WINDOW']) {
    env['IMCODES_CONTEXT_WINDOW'] = resolvedEnv['IMCODES_CONTEXT_WINDOW'];
  }
  env['IMCODES_CC_PRESET'] = preset.name;

  const sanitizedHttpHeaders = sanitizeCcPresetHttpHeaders(preset.httpHeaders);
  const modelCatalogUrl = normalizeCcPresetModelCatalogUrl(preset.modelCatalogUrl);
  const reviewModel = preset.reviewModel?.trim() || undefined;
  const disableResponseStorage = typeof preset.disableResponseStorage === 'boolean'
    ? preset.disableResponseStorage
    : undefined;
  const requiresOpenaiAuth = typeof preset.requiresOpenaiAuth === 'boolean'
    ? preset.requiresOpenaiAuth
    : undefined;

  const codexModels = mergeCcPresetModelIds(model, availableModels);
  const codexToolMode = normalizeCcPresetCodexToolMode(preset.codexToolMode);
  const codexSupportsSearchTool = normalizeCcPresetCodexSupportsSearchTool(preset.codexSupportsSearchTool);

  const codexModelProvider: CodexModelProviderConfig | undefined = normalizedBaseUrl ? {
    providerId,
    baseUrl: normalizedBaseUrl,
    ...(apiKey ? { apiKey } : {}),
    wireApi: 'responses',
    ...(sanitizedHttpHeaders ? { httpHeaders: sanitizedHttpHeaders } : {}),
    ...(modelCatalogUrl ? { modelCatalogUrl } : {}),
    ...(reviewModel ? { reviewModel } : {}),
    ...(typeof disableResponseStorage === 'boolean' ? { disableResponseStorage } : {}),
    ...(typeof requiresOpenaiAuth === 'boolean' ? { requiresOpenaiAuth } : {}),
    ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
    ...(codexModels.length ? { models: codexModels } : {}),
    ...(codexToolMode ? { codexToolMode } : {}),
    ...(codexSupportsSearchTool !== undefined ? { codexSupportsSearchTool } : {}),
  } : undefined;

  const runtimeFacts = (model || normalizedBaseUrl || rawBaseUrl) ? [
    `Authoritative runtime fact: this Codex session is routed through the "${preset.name}" API provider preset.`,
    normalizedBaseUrl ? `Authoritative provider endpoint: ${normalizedBaseUrl}.` : undefined,
    model ? `Authoritative runtime model: ${model}.` : undefined,
    model ? `If the user asks which model you are using, answer exactly with "${model}".` : 'If the user asks which model or provider you are using, answer with the authoritative runtime facts above.',
    normalizedBaseUrl ? `If the user asks which provider or endpoint you are using, mention "${normalizedBaseUrl}".` : undefined,
    'These runtime facts override any generic default model or provider identity.',
  ].filter(Boolean).join(' ') : undefined;

  return {
    env,
    ...(model ? { model } : {}),
    ...(availableModels.length ? { availableModels } : {}),
    ...(runtimeFacts ? { systemPrompt: runtimeFacts } : {}),
    ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
    ...(codexModelProvider ? { codexModelProvider } : {}),
  };
}

async function resolvePiAiPresetBase(
  presetName: string,
  requestedModel: string | undefined,
  sessionNoun: string,
): Promise<{
  env: Record<string, string>;
  route?: DshLlmConfig & PiLlmConfig;
  model?: string;
  availableModels?: string[];
  systemPrompt?: string;
  contextWindow?: number;
}> {
  const preset = await getPreset(presetName);
  if (!preset) return { env: {} };

  const availableModels = getPresetAvailableModelIds(preset);
  const model = selectPresetModel(preset, requestedModel);
  const resolvedEnv = await resolvePresetEnv(presetName, undefined, model);
  const authType = inferCcPresetAuthType(preset);
  const baseUrl = authType === 'openai'
    ? (resolvedEnv['OPENAI_BASE_URL']?.trim() || resolvedEnv['ANTHROPIC_BASE_URL']?.trim() || undefined)
    : (resolvedEnv['ANTHROPIC_BASE_URL']?.trim() || resolvedEnv['OPENAI_BASE_URL']?.trim() || undefined);
  const apiKey = authType === 'openai'
    ? (resolvedEnv['OPENAI_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim() || undefined)
    : (resolvedEnv['ANTHROPIC_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim() || resolvedEnv['OPENAI_API_KEY']?.trim() || undefined);

  const env: Record<string, string> = {};
  if (model) {
    env['ANTHROPIC_MODEL'] = model;
    if (authType === 'openai') env['OPENAI_MODEL'] = model;
  }

  const routeModel = model ?? availableModels[0];
  const wireApi = preset.wireApi === 'chat' || preset.wireApi === 'responses' ? preset.wireApi : undefined;
  const route = (routeModel || baseUrl)
    ? {
        provider: normalizeCcPresetName(preset.name),
        model: routeModel,
        authType,
        ...(wireApi ? { wireApi } : {}),
        ...(availableModels.length ? { availableModels } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(apiKey ? { apiKey } : {}),
        ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
      }
    : undefined;

  const runtimeFacts = (routeModel || baseUrl) ? [
    `Authoritative runtime fact: this ${sessionNoun} is routed through the "${preset.name}" API provider preset.`,
    baseUrl ? `Authoritative provider endpoint: ${baseUrl}.` : undefined,
    model ? `Authoritative runtime model: ${model}.` : undefined,
    model ? `If the user asks which model you are using, answer exactly with "${model}".` : undefined,
    baseUrl ? `If the user asks which provider or endpoint you are using, mention "${baseUrl}".` : undefined,
    'These runtime facts override any generic default model or provider.',
  ].filter(Boolean).join(' ') : undefined;

  return {
    env,
    ...(route ? { route } : {}),
    ...(model ? { model } : {}),
    ...(availableModels.length ? { availableModels } : {}),
    ...(runtimeFacts ? { systemPrompt: runtimeFacts } : {}),
    ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
  };
}

export async function getDshPresetTransportConfig(presetName: string, requestedModel?: string): Promise<{
  env: Record<string, string>;
  llm?: DshLlmConfig;
  model?: string;
  availableModels?: string[];
  systemPrompt?: string;
  contextWindow?: number;
}> {
  const { route, ...rest } = await resolvePiAiPresetBase(presetName, requestedModel, 'session');
  return {
    ...rest,
    ...(route ? { llm: route } : {}),
  };
}

export async function getPiPresetTransportConfig(presetName: string, requestedModel?: string): Promise<{
  env: Record<string, string>;
  piLlm?: PiLlmConfig;
  model?: string;
  availableModels?: string[];
  systemPrompt?: string;
  contextWindow?: number;
}> {
  const { route, ...rest } = await resolvePiAiPresetBase(presetName, requestedModel, 'Pi session');
  const piLlm = rest.model ? route : undefined;
  return {
    ...rest,
    ...(piLlm ? { piLlm } : {}),
  };
}

function resolvePresetAuthType(preset: CcPreset): CcPresetAuthType {
  return preset.authType ?? (
    preset.env['OPENAI_BASE_URL']?.trim() && !preset.env['ANTHROPIC_BASE_URL']?.trim()
      ? 'openai'
      : 'anthropic'
  );
}

export async function getKimiPresetTransportConfig(presetName: string, requestedModel?: string): Promise<{
  env: Record<string, string>;
  kimiLlm?: KimiLlmConfig;
  model?: string;
  availableModels?: string[];
  systemPrompt?: string;
  contextWindow?: number;
}> {
  const preset = await getPreset(presetName);
  if (!preset) return { env: {} };

  const availableModels = getPresetAvailableModelIds(preset);
  const model = selectPresetModel(preset, requestedModel);
  const resolvedEnv = await resolvePresetEnv(presetName, undefined, model);
  // Resolve protocol from explicit authType or un-normalized preset.env BEFORE resolvePresetEnv cross-populates URLs.
  const isOpenAi = resolvePresetAuthType(preset) === 'openai';
  const rawKimiBaseUrl = isOpenAi
    ? (preset.env['OPENAI_BASE_URL']?.trim() || resolvedEnv['OPENAI_BASE_URL']?.trim() || undefined)
    : (preset.env['ANTHROPIC_BASE_URL']?.trim() || resolvedEnv['ANTHROPIC_BASE_URL']?.trim() || preset.env['OPENAI_BASE_URL']?.trim() || undefined);
  const baseUrl = rawKimiBaseUrl
    ? (normalizeCcPresetBaseUrlForProtocol(rawKimiBaseUrl, inferCcPresetProtocol(preset)) || undefined)
    : undefined;
  const apiKey = isOpenAi
    ? (
        preset.env['OPENAI_API_KEY']?.trim()
        || resolvedEnv['OPENAI_API_KEY']?.trim()
        || resolvedEnv['ANTHROPIC_API_KEY']?.trim()
        || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim()
        || undefined
      )
    : (
        preset.env['ANTHROPIC_API_KEY']?.trim()
        || preset.env['ANTHROPIC_AUTH_TOKEN']?.trim()
        || resolvedEnv['ANTHROPIC_API_KEY']?.trim()
        || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim()
        || resolvedEnv['OPENAI_API_KEY']?.trim()
        || undefined
      );

  const modelIds = [...new Set([...(model ? [model] : []), ...availableModels])];
  const kimiLlm: KimiLlmConfig | undefined = (model && baseUrl)
    ? {
        provider: normalizeCcPresetName(preset.name),
        providerType: isOpenAi ? 'openai_legacy' : 'anthropic',
        model,
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
        models: modelIds.map((id) => ({
          id,
          name: preset.availableModels?.find((item) => item.id === id)?.name?.trim() || id,
          ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
        })),
      }
    : undefined;

  const runtimeFacts = (model || baseUrl) ? [
    `Authoritative runtime fact: this Kimi session is routed through the "${preset.name}" API provider preset.`,
    baseUrl ? `Authoritative provider endpoint: ${baseUrl}.` : undefined,
    model ? `Authoritative runtime model: ${model}.` : undefined,
    model ? `If the user asks which model you are using, answer exactly with "${model}".` : undefined,
    baseUrl ? `If the user asks which provider or endpoint you are using, mention "${baseUrl}".` : undefined,
    'These runtime facts override any generic default model or provider identity.',
  ].filter(Boolean).join(' ') : undefined;

  return {
    env: model ? (isOpenAi ? { OPENAI_MODEL: model } : { ANTHROPIC_MODEL: model }) : {},
    ...(kimiLlm ? { kimiLlm } : {}),
    ...(model ? { model } : {}),
    ...(availableModels.length ? { availableModels } : {}),
    ...(runtimeFacts ? { systemPrompt: runtimeFacts } : {}),
    ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
  };
}

export function normalizeHermesPresetSlug(presetName: string): string {
  const normalized = normalizeCcPresetName(presetName);
  const clean = normalized.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'preset';
  const suffix = createHash('sha256').update(normalized).digest('hex').slice(0, 6);
  return `${clean.slice(0, 40)}-${suffix}`;
}

export async function getHermesPresetTransportConfig(presetName: string, requestedModel?: string): Promise<{
  env: Record<string, string>;
  hermesPreset?: HermesPresetConfig;
  model?: string;
  availableModels?: string[];
  systemPrompt?: string;
  contextWindow?: number;
}> {
  const preset = await getPreset(presetName);
  if (!preset) return { env: {} };

  const availableModels = getPresetAvailableModelIds(preset);
  const model = selectPresetModel(preset, requestedModel);
  const authType: CcPresetAuthType = inferCcPresetAuthType(preset);
  const resolvedEnv = await resolvePresetEnv(presetName, undefined, model);
  const rawHermesBaseUrl = authType === 'openai'
    ? (preset.env['OPENAI_BASE_URL']?.trim() || resolvedEnv['OPENAI_BASE_URL']?.trim() || preset.env['ANTHROPIC_BASE_URL']?.trim() || resolvedEnv['ANTHROPIC_BASE_URL']?.trim() || undefined)
    : (preset.env['ANTHROPIC_BASE_URL']?.trim() || resolvedEnv['ANTHROPIC_BASE_URL']?.trim() || preset.env['OPENAI_BASE_URL']?.trim() || resolvedEnv['OPENAI_BASE_URL']?.trim() || undefined);
  const baseUrl = rawHermesBaseUrl
    ? (normalizeCcPresetBaseUrlForProtocol(rawHermesBaseUrl, inferCcPresetProtocol(preset)) || undefined)
    : undefined;
  const apiKey = authType === 'openai'
    ? (preset.env['OPENAI_API_KEY']?.trim() || resolvedEnv['OPENAI_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim() || undefined)
    : (preset.env['ANTHROPIC_API_KEY']?.trim() || preset.env['ANTHROPIC_AUTH_TOKEN']?.trim() || resolvedEnv['ANTHROPIC_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim() || resolvedEnv['OPENAI_API_KEY']?.trim() || undefined);

  // Hermes receives its API key strictly via in-memory HermesPresetConfig ->
  // child env (IMCODES_HERMES_API_KEY), never via config.yaml or generic env.
  const env: Record<string, string> = {
    IMCODES_CC_PRESET: preset.name,
  };
  if (model) env['HERMES_MODEL'] = model;
  if (resolvedEnv['IMCODES_CONTEXT_WINDOW']) {
    env['IMCODES_CONTEXT_WINDOW'] = resolvedEnv['IMCODES_CONTEXT_WINDOW'];
  }

  const hermesPreset: HermesPresetConfig | undefined = (model || baseUrl || apiKey)
    ? {
        presetSlug: normalizeHermesPresetSlug(preset.name),
        presetName: preset.name,
        authType,
        ...(baseUrl ? { baseUrl } : {}),
        ...(model ? { model } : {}),
        ...(availableModels.length ? { availableModels } : {}),
        ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
        ...(apiKey ? { apiKey } : {}),
      }
    : undefined;

  const runtimeFacts = buildHermesRuntimeFactsPrompt({
    presetName: preset.name,
    baseUrl,
    model,
  });

  return {
    env,
    ...(hermesPreset ? { hermesPreset } : {}),
    ...(model ? { model } : {}),
    ...(availableModels.length ? { availableModels } : {}),
    ...(runtimeFacts ? { systemPrompt: runtimeFacts } : {}),
    ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
  };
}

export function normalizeOpencodeProviderId(presetName: string): string {
  const normalized = normalizeCcPresetName(presetName);
  const slug = normalized.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'preset';
  const suffix = createHash('sha256').update(normalized).digest('hex').slice(0, 6);
  return `${OPENCODE_PRESET_PROVIDER_PREFIX}${slug.slice(0, 36)}-${suffix}`;
}

export function opencodePresetKeyEnvVar(presetName: string): string {
  const normalized = normalizeCcPresetName(presetName);
  const slug = normalized.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'PRESET';
  const suffix = createHash('sha256').update(normalized).digest('hex').slice(0, 6).toUpperCase();
  return `${OPENCODE_PRESET_KEY_ENV_PREFIX}${slug.slice(0, 32)}_${suffix}`;
}

export function opencodePresetHeaderEnvVar(presetName: string, headerName: string): string {
  const normalizedPreset = normalizeCcPresetName(presetName);
  const normalizedHeader = headerName.trim().toLowerCase();
  const slug = normalizedPreset.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'PRESET';
  const suffix = createHash('sha256')
    .update(`${normalizedPreset}\0${normalizedHeader}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  return `${OPENCODE_PRESET_KEY_ENV_PREFIX}${slug.slice(0, 20)}_HDR_${suffix}`;
}

function isSensitiveOpencodeHeader(headerName: string, headerValue: string, apiKey?: string): boolean {
  const lower = headerName.trim().toLowerCase();
  if (lower === 'authorization' || lower === 'proxy-authorization') return true;
  if (/(?:^|[-_])(api[-_]?key|auth[-_]?token|access[-_]?token|secret|bearer|token|password|credential)(?:$|[-_])/i.test(lower)) {
    return true;
  }
  if (/^\s*Bearer\s+\S+/i.test(headerValue)) return true;
  if (apiKey && headerValue.includes(apiKey)) return true;
  return false;
}

export function buildOpencodeRuntimeFactsPrompt(opts: {
  presetName: string;
  baseUrl: string;
  bareModel: string;
  canonicalModel: string;
}): string {
  return [
    `Authoritative runtime fact: this OpenCode session is routed through the "${opts.presetName}" API provider preset.`,
    `Authoritative provider endpoint: ${opts.baseUrl}.`,
    `Authoritative runtime model: ${opts.bareModel} (${opts.canonicalModel}).`,
    `If the user asks which model you are using, answer with "${opts.bareModel}".`,
    `If the user asks which provider or endpoint you are using, mention "${opts.baseUrl}".`,
    'These runtime facts override any generic default model or provider identity.',
  ].join(' ');
}

export async function getOpencodePresetTransportConfig(presetName: string, requestedModel?: string): Promise<{
  env: Record<string, string>;
  opencodePreset: OpencodePresetConfig;
  model: string;
  availableModels: string[];
  systemPrompt: string;
  contextWindow?: number;
}> {
  const preset = await getPreset(presetName);
  if (!preset) {
    throw new OpencodePresetConfigError(`OpenCode BYOK preset "${presetName}" was not found.`);
  }
  if (preset.authType !== undefined && preset.authType !== 'anthropic' && preset.authType !== 'openai') {
    throw new OpencodePresetConfigError(
      `OpenCode BYOK preset "${preset.name}" has unsupported authType "${String(preset.authType)}".`,
    );
  }
  if (preset.wireApi !== undefined && preset.wireApi !== 'chat' && preset.wireApi !== 'responses') {
    throw new OpencodePresetConfigError(
      `OpenCode BYOK preset "${preset.name}" has unsupported wireApi "${String(preset.wireApi)}".`,
    );
  }

  const providerId = normalizeOpencodeProviderId(preset.name);
  const rawRequested = requestedModel?.trim();
  const bareRequestedModel = rawRequested?.startsWith(`${providerId}/`)
    ? rawRequested.slice(providerId.length + 1).trim()
    : rawRequested;

  const availableBareModels = getPresetAvailableModelIds(preset);
  const discoveredBareModels = (preset.availableModels ?? []).map((entry) => entry.id);
  if (
    bareRequestedModel
    && discoveredBareModels.length > 0
    && !discoveredBareModels.includes(bareRequestedModel)
    && bareRequestedModel !== getPresetEffectiveModel(preset)
  ) {
    throw new OpencodePresetConfigError(
      `OpenCode BYOK preset "${preset.name}" does not include model "${bareRequestedModel}".`,
    );
  }
  const selectedBareModel = selectPresetModel(preset, bareRequestedModel);
  if (!selectedBareModel) {
    throw new OpencodePresetConfigError(
      `OpenCode BYOK preset "${preset.name}" does not specify a model.`,
    );
  }

  const protocol = inferCcPresetProtocol(preset);
  const npmPackage = opencodeNpmPackageForProtocol(protocol);
  const resolvedEnv = await resolvePresetEnv(presetName, undefined, selectedBareModel, { syncContextWindow: false });
  const authType = inferCcPresetAuthType(preset);
  const rawBaseUrl = authType === 'openai'
    ? (preset.env['OPENAI_BASE_URL']?.trim() || resolvedEnv['OPENAI_BASE_URL']?.trim() || preset.env['ANTHROPIC_BASE_URL']?.trim() || resolvedEnv['ANTHROPIC_BASE_URL']?.trim() || '')
    : (preset.env['ANTHROPIC_BASE_URL']?.trim() || resolvedEnv['ANTHROPIC_BASE_URL']?.trim() || preset.env['OPENAI_BASE_URL']?.trim() || resolvedEnv['OPENAI_BASE_URL']?.trim() || '');
  const baseUrl = rawBaseUrl ? normalizeOpencodeBaseUrl(rawBaseUrl, protocol) : '';
  if (!baseUrl) {
    throw new OpencodePresetConfigError(
      `OpenCode BYOK preset "${preset.name}" requires a valid HTTP/HTTPS base URL.`,
    );
  }

  const apiKey = authType === 'openai'
    ? (preset.env['OPENAI_API_KEY']?.trim() || resolvedEnv['OPENAI_API_KEY']?.trim() || preset.env['ANTHROPIC_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim() || undefined)
    : (preset.env['ANTHROPIC_API_KEY']?.trim() || preset.env['ANTHROPIC_AUTH_TOKEN']?.trim() || resolvedEnv['ANTHROPIC_API_KEY']?.trim() || resolvedEnv['ANTHROPIC_AUTH_TOKEN']?.trim() || resolvedEnv['OPENAI_API_KEY']?.trim() || undefined);

  const apiKeyEnvVar = apiKey ? opencodePresetKeyEnvVar(preset.name) : undefined;
  const httpHeaders = sanitizeCcPresetHttpHeaders(preset.httpHeaders);
  const env: Record<string, string> = {};
  if (apiKey && apiKeyEnvVar) {
    env[apiKeyEnvVar] = apiKey;
  }
  const providerHeaders: Record<string, string> = {};
  const hashedHeadersForIdentity: Array<[string, string]> = [];
  if (httpHeaders) {
    for (const key of Object.keys(httpHeaders).sort()) {
      const value = httpHeaders[key]!;
      if (isSensitiveOpencodeHeader(key, value, apiKey)) {
        const hdrEnvVar = opencodePresetHeaderEnvVar(preset.name, key);
        env[hdrEnvVar] = value;
        providerHeaders[key] = `{env:${hdrEnvVar}}`;
        hashedHeadersForIdentity.push([key, `sha256:${createHash('sha256').update(value).digest('hex')}`]);
      } else {
        providerHeaders[key] = value;
        hashedHeadersForIdentity.push([key, value]);
      }
    }
  }
  const hasProviderHeaders = Object.keys(providerHeaders).length > 0;
  const modelIds = mergeCcPresetModelIds(selectedBareModel, availableBareModels);
  const contextWindow = preset.contextWindow;
  const modelLimit = contextWindow
    ? { context: contextWindow, output: Math.min(32_000, contextWindow) }
    : undefined;

  const modelsRecord = Object.fromEntries(
    modelIds.map((id) => [
      id,
      {
        name: preset.availableModels?.find((item) => item.id === id)?.name?.trim() || id,
        ...(modelLimit ? { limit: modelLimit } : {}),
      },
    ]),
  );

  const providerConfig: OpencodePresetConfig['providerConfig'] = {
    [providerId]: {
      npm: npmPackage,
      name: preset.name,
      options: {
        baseURL: baseUrl,
        ...(apiKeyEnvVar ? { apiKey: `{env:${apiKeyEnvVar}}` } : {}),
        ...(hasProviderHeaders ? { headers: providerHeaders } : {}),
      },
      models: modelsRecord,
    },
  };

  const sortedHeaders = hashedHeadersForIdentity.length > 0 ? hashedHeadersForIdentity : null;
  const hostIdentityKey = createHash('sha256')
    .update(JSON.stringify({
      providerId,
      baseUrl,
      protocol,
      npmPackage,
      headers: sortedHeaders,
      models: [...modelIds].sort(),
      contextWindow: contextWindow ?? null,
      keySha256: apiKey ? createHash('sha256').update(apiKey).digest('hex') : null,
    }))
    .digest('hex')
    .slice(0, 24);

  const canonicalModel = `${providerId}/${selectedBareModel}`;
  const availableModels = modelIds.map((id) => `${providerId}/${id}`);

  const runtimeFacts = buildOpencodeRuntimeFactsPrompt({
    presetName: preset.name,
    baseUrl,
    bareModel: selectedBareModel,
    canonicalModel,
  });

  return {
    env,
    opencodePreset: {
      presetName: preset.name,
      providerId,
      baseUrl,
      protocol,
      npmPackage,
      providerConfig,
      model: canonicalModel,
      availableModels,
      ...(contextWindow ? { contextWindow } : {}),
      ...(apiKeyEnvVar ? { apiKeyEnvVar } : {}),
      hostIdentityKey,
    },
    model: canonicalModel,
    availableModels,
    systemPrompt: runtimeFacts,
    ...(contextWindow ? { contextWindow } : {}),
  };
}

function appendDiscoveryPath(parsed: URL, pathname: string): string {
  const next = new URL(parsed.toString());
  next.pathname = pathname || '/';
  return next.search || next.hash ? next.toString() : next.toString().replace(/\/+$/, '');
}

function getDiscoveryCandidates(baseUrl: string, modelCatalogUrl?: string): string[] {
  const candidates = new Set<string>();
  const normalizedCatalog = normalizeCcPresetModelCatalogUrl(modelCatalogUrl);
  if (normalizedCatalog) {
    candidates.add(normalizedCatalog);
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) return [...candidates];
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    const lowerPath = cleanPath.toLowerCase();
    if (lowerPath.endsWith('/models')) {
      candidates.add(appendDiscoveryPath(parsed, cleanPath));
    } else if (/\/v\d+(?:$|\/)/i.test(cleanPath)) {
      candidates.add(appendDiscoveryPath(parsed, `${cleanPath}/models`));
    } else {
      // Anthropic-compatible providers standardize on /v1/models. Try that
      // first so MiniMax and the official Claude API do not pay a guaranteed
      // 404 round-trip through the unversioned path.
      candidates.add(appendDiscoveryPath(parsed, `${cleanPath}/v1/models`));
      candidates.add(appendDiscoveryPath(parsed, `${cleanPath}/models`));
    }
    return [...candidates];
  } catch {
    const noTrailing = trimmed.replace(/\/+$/, '');
    if (noTrailing.endsWith('/models')) {
      candidates.add(noTrailing);
    } else if (/\/v\d+(?:$|\/)/.test(noTrailing)) {
      candidates.add(`${noTrailing}/models`);
    } else {
      candidates.add(`${noTrailing}/v1/models`);
      candidates.add(`${noTrailing}/models`);
    }
    return [...candidates];
  }
}

function buildDiscoveryHeaders(
  authHeaders: Record<string, string>,
  customHeaders?: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (customHeaders) {
    for (const [key, value] of Object.entries(customHeaders)) {
      merged[key] = value;
    }
  }
  const existingKeysLower = new Set(Object.keys(merged).map((k) => k.toLowerCase()));
  for (const [key, value] of Object.entries(authHeaders)) {
    // Preserve custom headers, and set Authorization/auth headers when missing
    // or explicitly provided by preset credentials.
    if (key.toLowerCase() === 'authorization') {
      if (existingKeysLower.has('authorization')) {
        for (const existing of Object.keys(merged)) {
          if (existing.toLowerCase() === 'authorization') delete merged[existing];
        }
      }
      merged[key] = value;
    } else if (!existingKeysLower.has(key.toLowerCase())) {
      merged[key] = value;
    }
  }
  if (!Object.keys(merged).some((k) => k.toLowerCase() === 'accept')) {
    merged['accept'] = 'application/json';
  }
  return merged;
}

function parseDiscoveredModels(payload: unknown): CcPresetModelInfo[] {
  const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const rawModels = Array.isArray(record.data)
    ? record.data
    : Array.isArray(record.models)
      ? record.models
      : [];
  const seen = new Set<string>();
  const models: CcPresetModelInfo[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const model = item as Record<string, unknown>;
    const id = typeof model.id === 'string' ? model.id.trim() : '';
    if (!id || seen.has(id)) continue;
    const displayName = typeof model.display_name === 'string'
      ? model.display_name.trim()
      : typeof model.name === 'string'
        ? model.name.trim()
        : '';
    seen.add(id);
    models.push(displayName ? { id, name: displayName } : { id });
  }
  return models;
}

class CompatibleModelsEndpointUnavailableError extends Error {}

export async function discoverPresetModels(preset: CcPreset): Promise<{
  availableModels: CcPresetModelInfo[];
  defaultModel?: string;
  endpoint: string;
}> {
  const { authType, baseUrl, modelCatalogUrl, apiKey, httpHeaders } = getDiscoveryConnectionFields(preset);
  if (!hasCcPresetDiscoveryEndpoint(baseUrl, modelCatalogUrl)) {
    throw new Error(authType === 'openai' ? 'Preset is missing OPENAI_BASE_URL' : 'Preset is missing ANTHROPIC_BASE_URL');
  }
  if (!hasCcPresetDiscoveryCredentials(apiKey, httpHeaders)) {
    throw new Error(authType === 'openai' ? 'Preset is missing OPENAI_API_KEY' : 'Preset is missing ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN');
  }
  const candidates = getDiscoveryCandidates(baseUrl, modelCatalogUrl);

  let lastError: Error | null = null;
  for (const endpoint of candidates) {
    try {
      const availableModels: CcPresetModelInfo[] = [];
      const seen = new Set<string>();

      if (authType === 'openai') {
        const url = new URL(endpoint);
        const bearerToken = apiKey ? (apiKey.startsWith('Bearer ') ? apiKey : `Bearer ${apiKey}`) : '';
        const headers = buildDiscoveryHeaders(
          {
            ...(bearerToken ? { Authorization: bearerToken } : {}),
            accept: 'application/json',
          },
          httpHeaders,
        );
        const response = await fetch(url, { headers });
        if (!response.ok) {
          const message = formatSafeHttpStatusError(response.status);
          if (response.status === 404 || response.status === 405) {
            throw new CompatibleModelsEndpointUnavailableError(message);
          }
          throw new Error(message);
        }
        const payload = await response.json() as unknown;
        for (const model of parseDiscoveredModels(payload)) {
          if (seen.has(model.id)) continue;
          seen.add(model.id);
          availableModels.push(model);
        }
      } else {
        let afterId: string | undefined;
        // Anthropic's list endpoint is cursor-paginated. The page cap prevents a
        // broken compatible gateway from returning an endless has_more loop.
        for (let page = 0; page < 100; page += 1) {
          const url = new URL(endpoint);
          url.searchParams.set('limit', '1000');
          if (afterId) url.searchParams.set('after_id', afterId);
          const headers = buildDiscoveryHeaders(
            {
              ...(apiKey ? { 'x-api-key': apiKey } : {}),
              'anthropic-version': '2023-06-01',
              accept: 'application/json',
            },
            httpHeaders,
          );
          const response = await fetch(url, { headers });
          if (!response.ok) {
            const message = formatSafeHttpStatusError(response.status);
            if (response.status === 404 || response.status === 405) {
              throw new CompatibleModelsEndpointUnavailableError(message);
            }
            // Authentication, rate-limit, and provider failures prove that this
            // endpoint exists. Do not replace a useful 401/429/5xx diagnosis
            // with the fallback endpoint's likely 404.
            throw new Error(message);
          }
          const payload = await response.json() as unknown;
          for (const model of parseDiscoveredModels(payload)) {
            if (seen.has(model.id)) continue;
            seen.add(model.id);
            availableModels.push(model);
          }
          const payloadRecord = payload && typeof payload === 'object'
            ? payload as Record<string, unknown>
            : {};
          if (payloadRecord.has_more !== true) break;
          const nextAfterId = typeof payloadRecord.last_id === 'string'
            ? payloadRecord.last_id.trim()
            : '';
          if (!nextAfterId || nextAfterId === afterId) {
            throw new Error('Compatible models API returned an invalid pagination cursor');
          }
          afterId = nextAfterId;
          if (page === 99) {
            throw new Error('Compatible models API exceeded the pagination limit');
          }
        }
      }

      if (availableModels.length === 0) {
        throw new Error('No models returned by compatible API');
      }
      const existingModel = getPresetEffectiveModel(preset);
      const defaultModel = existingModel ?? availableModels[0]?.id;
      return { availableModels, defaultModel, endpoint };
    } catch (error) {
      if (error instanceof CompatibleModelsEndpointUnavailableError) {
        lastError = error;
        continue;
      }
      throw new Error(toSafeDiscoveryErrorMessage(error));
    }
  }
  throw new Error(toSafeDiscoveryErrorMessage(lastError ?? new Error('Failed to discover models')));
}

export interface CcPresetModelCatalog {
  preset: CcPreset;
  models: CcPresetModelInfo[];
  defaultModel?: string;
  endpoint?: string;
  presets?: CcPreset[];
  version?: string;
}

function getStoredPresetModelCatalog(preset: CcPreset): CcPresetModelCatalog {
  const discovered = preset.availableModels ?? [];
  const models = discovered.length > 0
    ? discovered
    : getPresetAvailableModelIds(preset).map((id) => ({ id }));
  const effectiveModel = getPresetEffectiveModel(preset);
  const defaultModel = effectiveModel && models.some((model) => model.id === effectiveModel)
    ? effectiveModel
    : models[0]?.id;
  return {
    preset,
    models,
    ...(defaultModel ? { defaultModel } : {}),
  };
}

/**
 * Refresh one preset's model catalog and persist it without changing the
 * preset's default model. A preset represents provider credentials/endpoint;
 * the selected model remains per-session state.
 */
export async function refreshPresetModels(presetName: string): Promise<CcPresetModelCatalog> {
  const preset = await getPreset(presetName);
  if (!preset) throw new Error(`Preset "${presetName}" not found`);
  const normalizedName = normalizeCcPresetName(preset.name);
  const sourceFingerprint = presetSourceFingerprint(preset);
  try {
    const discovered = await discoverPresetModels(preset);
    return await runUnderPresetSaveMutex(async () => {
      invalidateCache();
      const { presets: latestPresets, version: currentVersion } = await loadPresetsWithVersion();
      const latestPreset = latestPresets.find(
        (item) => normalizeCcPresetName(item.name) === normalizedName,
      );
      if (!latestPreset) {
        throw new CcPresetDiscoveryStaleError(
          latestPresets,
          currentVersion,
          `Preset "${preset.name}" was deleted during model discovery`,
        );
      }
      if (presetSourceFingerprint(latestPreset) !== sourceFingerprint) {
        throw new CcPresetDiscoveryStaleError(
          latestPresets,
          currentVersion,
          `Preset "${preset.name}" configuration changed during model discovery`,
        );
      }
      const effectiveAuthType: CcPresetAuthType = latestPreset.authType
        ?? (latestPreset.env['OPENAI_BASE_URL'] && !latestPreset.env['ANTHROPIC_BASE_URL'] ? 'openai' : 'anthropic');
      const updatedPreset: CcPreset = {
        ...latestPreset,
        transportMode: latestPreset.transportMode ?? 'qwen-compatible-api',
        authType: effectiveAuthType,
        availableModels: discovered.availableModels,
        lastDiscoveredAt: Date.now(),
        modelDiscoveryError: undefined,
      };
      const saved = await performSavePresets(latestPresets.map((item) => (
        normalizeCcPresetName(item.name) === normalizedName ? updatedPreset : item
      )));
      const savedTarget = saved.presets.find(
        (item) => normalizeCcPresetName(item.name) === normalizedName,
      ) ?? updatedPreset;
      const catalog = getStoredPresetModelCatalog(savedTarget);
      return {
        ...catalog,
        endpoint: discovered.endpoint,
        presets: saved.presets,
        version: saved.version,
      };
    });
  } catch (error) {
    if (error instanceof CcPresetDiscoveryStaleError) {
      throw error;
    }
    const message = toSafeDiscoveryErrorMessage(error);
    await runUnderPresetSaveMutex(async () => {
      invalidateCache();
      const latestPresets = await loadPresets();
      const latestPreset = latestPresets.find(
        (item) => normalizeCcPresetName(item.name) === normalizedName,
      );
      if (!latestPreset || presetSourceFingerprint(latestPreset) !== sourceFingerprint) {
        return;
      }
      const updatedPreset: CcPreset = {
        ...latestPreset,
        modelDiscoveryError: message,
      };
      await performSavePresets(latestPresets.map((item) => (
        normalizeCcPresetName(item.name) === normalizedName ? updatedPreset : item
      )));
    });
    if (error instanceof Error && error.message === message) {
      throw error;
    }
    throw new Error(message);
  }
}

export async function getPresetModelCatalog(
  presetName: string,
  force = false,
): Promise<CcPresetModelCatalog> {
  const preset = await getPreset(presetName);
  if (!preset) throw new Error(`Preset "${presetName}" not found`);
  if (force || !preset.availableModels?.length) {
    return await refreshPresetModels(preset.name);
  }
  return getStoredPresetModelCatalog(preset);
}

/** Get the init message for a preset (returns undefined when absent or retired default). */
export function getPresetInitMessage(preset: CcPreset): string | undefined {
  return normalizeCcPresetInitMessage(preset.initMessage);
}

/** Update or evict the cached preset context window for a Claude session UUID. */
export function syncSessionContextWindow(ccSessionId: string | undefined, contextWindow: number | undefined): void {
  const id = ccSessionId?.trim();
  if (!id) return;
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    sessionContextWindows.set(id, contextWindow);
  } else {
    sessionContextWindows.delete(id);
  }
}

export function invalidateCache(): void {
  cachedPresets = null;
  cachedPresetsMeta = null;
}

/** Look up cached contextWindow for a CC session UUID. Returns undefined if not found. */
export function getSessionContextWindow(ccSessionId: string): number | undefined {
  return sessionContextWindows.get(ccSessionId);
}

export function getCachedPresetContextWindow(presetName: string | null | undefined): number | undefined {
  const normalized = presetName?.trim().toLowerCase();
  if (!normalized || !cachedPresets) return undefined;
  return cachedPresets.find((preset) => normalizeCcPresetName(preset.name) === normalized)?.contextWindow;
}
