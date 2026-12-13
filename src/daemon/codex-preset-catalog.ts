import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { CcPresetCodexToolMode, CodexModelProviderConfig } from '../../shared/cc-presets.js';
import { mergeCcPresetModelIds } from '../../shared/cc-presets.js';
import { looksLikeCodexModelId } from '../shared/models/options.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';

export const CODEX_DEFAULT_CATALOG_AUTO_COMPACT_RATIO = 0.9;
export const CODEX_DEFAULT_TOOL_MODE: CcPresetCodexToolMode = 'code_mode_only';
export const CODEX_DEFAULT_CONTEXT_WINDOW = 258_400;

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
}): boolean {
  if (params.models.length === 0) return false;
  if (
    typeof params.contextWindow === 'number'
    && Number.isFinite(params.contextWindow)
    && params.contextWindow > 0
  ) {
    return true;
  }
  if (params.codexToolMode !== undefined) return true;
  // Built-in Codex models without explicit contextWindow/codexToolMode retain
  // Codex's native built-in model catalog metadata; unknown custom slugs get
  // a generated catalog entry with explicit window & auto-compact defaults.
  return params.models.some((modelId) => !looksLikeCodexModelId(modelId));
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
  shell_type: 'shell_command';
  visibility: 'list';
  supported_in_api: boolean;
  priority: number;
  input_modalities: ['text', 'image'];
  base_instructions: string;
  support_verbosity: boolean;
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
}): CodexCatalogDocument | null {
  const uniqueModels = mergeCcPresetModelIds(undefined, params.models);
  if (uniqueModels.length === 0) return null;

  const toolMode: CcPresetCodexToolMode = params.codexToolMode ?? CODEX_DEFAULT_TOOL_MODE;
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
      shell_type: 'shell_command',
      visibility: 'list',
      supported_in_api: true,
      priority: index,
      input_modalities: ['text', 'image'],
      base_instructions: '',
      support_verbosity: false,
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
