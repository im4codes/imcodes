import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { CcPresetCodexToolMode, CodexModelProviderConfig } from '../../shared/cc-presets.js';
import {
  mergeCcPresetModelIds,
  normalizeCcPresetCodexSupportsSearchTool,
  normalizeCcPresetCodexToolMode,
} from '../../shared/cc-presets.js';
import { CODEX_MODEL_IDS } from '../shared/models/options.js';
import { getCodexHome } from '../util/codex-rollout-path.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';

export const CODEX_DEFAULT_CATALOG_AUTO_COMPACT_RATIO = 0.9;
export const CODEX_DEFAULT_TOOL_MODE: CcPresetCodexToolMode = 'direct';
export const CODEX_DEFAULT_CONTEXT_WINDOW = 258_400;

const STATIC_BUILT_IN_CODEX_MODEL_IDS = new Set(
  CODEX_MODEL_IDS.map((id) => id.trim().toLowerCase()).filter(Boolean),
);
const cachedBuiltInModelsByPath = new Map<string, { mtimeMs: number; size: number; ids: Set<string> }>();

export function readCachedBuiltInCodexModelIdsSync(env?: Record<string, string | undefined>): Set<string> {
  const cachePath = join(getCodexHome(env ?? process.env), 'models_cache.json');
  try {
    const st = statSync(cachePath);
    const prev = cachedBuiltInModelsByPath.get(cachePath);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      return prev.ids;
    }
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      models?: Array<{ slug?: unknown }>;
    };
    const ids = new Set<string>();
    for (const entry of Array.isArray(parsed.models) ? parsed.models : []) {
      const slug = typeof entry?.slug === 'string' ? entry.slug.trim().toLowerCase() : '';
      if (slug) ids.add(slug);
    }
    cachedBuiltInModelsByPath.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, ids });
    return ids;
  } catch {
    cachedBuiltInModelsByPath.delete(cachePath);
    return new Set();
  }
}

function buildKnownBuiltInCodexModelSet(
  extraBuiltInModels?: Iterable<string>,
  env?: Record<string, string | undefined>,
): Set<string> {
  const knownBuiltIns = new Set<string>(STATIC_BUILT_IN_CODEX_MODEL_IDS);
  if (extraBuiltInModels) {
    for (const id of extraBuiltInModels) {
      const normalized = id.trim().toLowerCase();
      if (normalized) knownBuiltIns.add(normalized);
    }
  }
  for (const id of readCachedBuiltInCodexModelIdsSync(env)) {
    knownBuiltIns.add(id);
  }
  return knownBuiltIns;
}

export function isKnownBuiltInCodexModelId(
  modelId: string,
  extraBuiltInModels?: Iterable<string>,
  env?: Record<string, string | undefined>,
): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return false;
  return buildKnownBuiltInCodexModelSet(extraBuiltInModels, env).has(normalized);
}

export function resolveCodexPresetContextWindow(
  provider?: Pick<CodexModelProviderConfig, 'contextWindow'>,
  env?: Record<string, string | undefined>,
): number | undefined {
  if (
    typeof provider?.contextWindow === 'number'
    && Number.isFinite(provider.contextWindow)
    && provider.contextWindow > 0
  ) {
    return Math.trunc(provider.contextWindow);
  }
  const rawEnvWindow = env?.IMCODES_CONTEXT_WINDOW?.trim();
  if (!rawEnvWindow) return undefined;
  const parsed = Number(rawEnvWindow);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.trunc(parsed);
}

export function resolveCodexAutoCompactTokenLimit(contextWindow: number): number {
  return Math.max(1, Math.floor(contextWindow * CODEX_DEFAULT_CATALOG_AUTO_COMPACT_RATIO));
}

export function shouldGenerateCodexPresetCatalog(params: {
  models: readonly string[];
  contextWindow?: number;
  codexToolMode?: CcPresetCodexToolMode;
  codexSupportsSearchTool?: boolean;
  builtInModels?: Iterable<string>;
  env?: Record<string, string | undefined>;
}): boolean {
  if (params.models.length === 0) return false;
  if (
    typeof params.contextWindow === 'number'
    && Number.isFinite(params.contextWindow)
    && params.contextWindow > 0
  ) {
    return true;
  }
  if (normalizeCcPresetCodexToolMode(params.codexToolMode) !== undefined) return true;
  if (normalizeCcPresetCodexSupportsSearchTool(params.codexSupportsSearchTool) !== undefined) return true;
  // Only confirmed built-in Codex models (exact static CODEX_MODEL_IDS, live
  // model/list, or cached models_cache.json slugs) retain Codex's native
  // catalog when neither contextWindow nor codexToolMode is overridden. Custom
  // slugs—even Codex-prefixed ones like `codex-team-model`—must still get a
  // generated catalog with explicit window & direct defaults.
  const knownBuiltIns = buildKnownBuiltInCodexModelSet(params.builtInModels, params.env);
  return params.models.some((modelId) => {
    const normalized = modelId.trim().toLowerCase();
    return Boolean(normalized) && !knownBuiltIns.has(normalized);
  });
}

interface CodexCatalogReasoningLevel {
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  description: string;
}

const DEFAULT_SUPPORTED_REASONING_LEVELS: CodexCatalogReasoningLevel[] = [
  { effort: 'low', description: 'Low reasoning effort' },
  { effort: 'medium', description: 'Medium reasoning effort' },
  { effort: 'high', description: 'High reasoning effort' },
  { effort: 'xhigh', description: 'Extra high reasoning effort' },
];

export interface CodexCatalogModelEntry {
  slug: string;
  display_name: string;
  description: string;
  default_reasoning_level: 'medium';
  supported_reasoning_levels: CodexCatalogReasoningLevel[];
  shell_type: 'unified_exec';
  visibility: 'list';
  supported_in_api: boolean;
  priority: number;
  input_modalities: ['text', 'image'];
  base_instructions: string;
  apply_patch_tool_type: 'freeform';
  web_search_tool_type: 'text_and_image';
  supports_image_detail_original: boolean;
  include_skills_usage_instructions: boolean;
  include_plugin_usage_instructions: boolean;
  include_apps_usage_instructions: boolean;
  support_verbosity: boolean;
  default_verbosity: 'low';
  supports_search_tool: boolean;
  supports_reasoning_summaries: boolean;
  supports_parallel_tool_calls: boolean;
  experimental_supported_tools: string[];
  truncation_policy: { mode: 'tokens'; limit: number };
  effective_context_window_percent: number;
  tool_mode: CcPresetCodexToolMode;
  context_window: number;
  auto_compact_token_limit: number;
}

export interface CodexCatalogDocument {
  models: CodexCatalogModelEntry[];
}

export function buildCodexPresetCatalogDocument(params: {
  models: readonly string[];
  contextWindow?: number;
  codexToolMode?: CcPresetCodexToolMode;
  codexSupportsSearchTool?: boolean;
  defaultSupportsSearchTool?: boolean;
}): CodexCatalogDocument | null {
  const uniqueModels = mergeCcPresetModelIds(undefined, params.models);
  if (uniqueModels.length === 0) return null;

  const toolMode: CcPresetCodexToolMode = normalizeCcPresetCodexToolMode(params.codexToolMode) ?? CODEX_DEFAULT_TOOL_MODE;
  const explicitSupportsSearchTool = normalizeCcPresetCodexSupportsSearchTool(params.codexSupportsSearchTool);
  const supportsSearchTool = toolMode === 'direct'
    && (explicitSupportsSearchTool ?? (params.defaultSupportsSearchTool === true));
  const contextWindow = typeof params.contextWindow === 'number'
    && Number.isFinite(params.contextWindow)
    && params.contextWindow > 0
    ? Math.trunc(params.contextWindow)
    : CODEX_DEFAULT_CONTEXT_WINDOW;
  const autoCompactLimit = resolveCodexAutoCompactTokenLimit(contextWindow);

  return {
    models: uniqueModels.map((slug, index) => ({
      slug,
      display_name: slug,
      description: `Custom model ${slug}`,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: DEFAULT_SUPPORTED_REASONING_LEVELS,
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority: index,
      input_modalities: ['text', 'image'],
      base_instructions: '',
      apply_patch_tool_type: 'freeform',
      web_search_tool_type: 'text_and_image',
      supports_image_detail_original: true,
      include_skills_usage_instructions: false,
      include_plugin_usage_instructions: false,
      include_apps_usage_instructions: false,
      support_verbosity: true,
      default_verbosity: 'low',
      supports_search_tool: supportsSearchTool,
      supports_reasoning_summaries: true,
      supports_parallel_tool_calls: true,
      experimental_supported_tools: [],
      truncation_policy: { mode: 'tokens', limit: 10_000 },
      effective_context_window_percent: 100,
      tool_mode: toolMode,
      context_window: contextWindow,
      auto_compact_token_limit: autoCompactLimit,
    })),
  };
}

/**
 * Materialize a deterministic, content-hashed Codex `model_catalog_json` file
 * under the daemon's own `resolveImcodesHome()/codex-preset-catalogs/<sha256>.json`.
 *
 * Never accepts child/preset env overrides for the state root so a preset env
 * cannot redirect daemon catalog writes outside the daemon's authoritative home.
 */
export function ensureCodexPresetCatalogFileSync(params: {
  models: readonly string[];
  contextWindow?: number;
  codexToolMode?: CcPresetCodexToolMode;
  codexSupportsSearchTool?: boolean;
  defaultSupportsSearchTool?: boolean;
}): string | undefined {
  const doc = buildCodexPresetCatalogDocument(params);
  if (!doc) return undefined;

  const payload = JSON.stringify(doc, null, 2);
  const hash = createHash('sha256').update(payload).digest('hex').slice(0, 24);
  const catalogDir = resolve(resolveImcodesHome(), 'codex-preset-catalogs');
  const catalogPath = resolve(catalogDir, `${hash}.json`);
  const normalizedPrefix = catalogDir.endsWith(sep) ? catalogDir : `${catalogDir}${sep}`;
  if (!catalogPath.startsWith(normalizedPrefix)) {
    throw new Error(`Refusing Codex catalog write outside catalog directory: ${catalogPath}`);
  }

  if (existsSync(catalogPath)) return catalogPath;

  mkdirSync(catalogDir, { recursive: true, mode: 0o700 });
  const tmpPath = resolve(catalogDir, `${hash}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, catalogPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    if (!existsSync(catalogPath)) throw err;
  }
  return catalogPath;
}
