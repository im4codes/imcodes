import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  INSTALLER_CONFIG_BASENAME,
  NPM_REGISTRY_ENV_KEYS,
  resolveNpmRegistryPlan,
} from '../../shared/npm-registry.js';
import { getWindowsEnvValue } from '../agent/transport-paths.js';
import { imcodesStateDir } from './imcodes-state-dir.js';
import { resolveNpmCliJs, resolveNpxCliJs } from './node-datachannel-repair.mjs';

export interface ResolveBundledToolchainOptions {
  nodeExecPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface AugmentBundledNodeEnvOptions {
  nodeExecPath?: string;
  platform?: NodeJS.Platform;
  configRegistry?: unknown;
  ambientRegistry?: unknown;
  locale?: string;
  timeZone?: string;
  preferMirror?: boolean;
}

function resolveEffectiveNodeExecPath(nodeExecPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (typeof nodeExecPath === 'string' && nodeExecPath.trim().length > 0) {
    return nodeExecPath.trim();
  }
  const override = getWindowsEnvValue(env, 'IMCODES_NODE_BIN')?.trim();
  return override || process.execPath;
}

function readInstallerNpmRegistryBestEffort(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const configPath = path.join(imcodesStateDir(env), INSTALLER_CONFIG_BASENAME);
    if (!existsSync(configPath)) return undefined;
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { npmRegistry?: unknown };
    return typeof raw?.npmRegistry === 'string' ? raw.npmRegistry : undefined;
  } catch {
    return undefined;
  }
}

function normalizePathEntryForCompare(entry: string, isWindows: boolean): string {
  if (isWindows) {
    return entry.trim().replace(/[\\/]+$/, '').toLowerCase();
  }
  const trimmed = entry.trim().replace(/\/+$/, '');
  return trimmed || '/';
}

function extractDeduplicatedPathEntries(
  env: Record<string, string>,
  isWindows: boolean,
): { pathKey: string; delimiter: string; entries: string[] } {
  const delimiter = isWindows ? ';' : ':';
  const pathKeys = Object.keys(env).filter((k) => k.toUpperCase() === 'PATH');
  const canonicalKey = pathKeys.length === 1 ? pathKeys[0]! : 'PATH';
  const entries: string[] = [];
  const seen = new Set<string>();

  for (const key of pathKeys) {
    const raw = env[key] ?? '';
    for (const part of raw.split(delimiter)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const norm = normalizePathEntryForCompare(trimmed, isWindows);
      if (seen.has(norm)) continue;
      seen.add(norm);
      entries.push(trimmed);
    }
    if (key !== canonicalKey) {
      delete env[key];
    }
  }

  return { pathKey: canonicalKey, delimiter, entries };
}

/** Resolve the bundled `npm-cli.js` strictly beside the running Node binary (never ambient PATH). */
export function resolveBundledNpmCliJs(
  nodeExecPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveNpmCliJs('', resolveEffectiveNodeExecPath(nodeExecPath, env), {});
}

/** Resolve the bundled `npx-cli.js` strictly beside the running Node binary (never ambient PATH). */
export function resolveBundledNpxCliJs(
  nodeExecPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolveNpxCliJs('', resolveEffectiveNodeExecPath(nodeExecPath, env), {});
}

/**
 * Resolve the executable bin directory containing the bundled Node + `npm`/`npx`
 * shims (`bin` on POSIX, root bundle dir on Windows), or '' when incomplete.
 */
export function resolveBundledNodeBinDir(options: ResolveBundledToolchainOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nodeExec = resolveEffectiveNodeExecPath(options.nodeExecPath, env);
  const usesWinDrive = platform === 'win32' && /^[A-Za-z]:\\/.test(nodeExec);
  const binDir = usesWinDrive ? path.win32.dirname(nodeExec) : path.dirname(nodeExec);
  if (!binDir || !resolveBundledNpxCliJs(nodeExec, env)) {
    return '';
  }
  const wrapperName = platform === 'win32' ? 'npx.cmd' : 'npx';
  const wrapperPath = (usesWinDrive ? path.win32 : path).join(binDir, wrapperName);
  return existsSync(wrapperPath) ? binDir : '';
}

/**
 * Augment a child environment with:
 *   1. The bundled Node/npm/npx directory appended at the END of PATH (never hijacking system installs).
 *   2. Case-insensitive Windows `Path`/`PATH` deduplication.
 *   3. `npm_config_registry` mirror fallback policy when explicit user config is absent.
 */
export function augmentEnvWithBundledNodeToolchain(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: AugmentBundledNodeEnvOptions = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const isWindows = platform === 'win32';
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === 'string') result[k] = v;
  }

  const { pathKey, delimiter, entries } = extractDeduplicatedPathEntries(result, isWindows);
  const bundledBinDir = resolveBundledNodeBinDir({
    nodeExecPath: options.nodeExecPath,
    env: result,
    platform,
  });

  if (bundledBinDir) {
    const targetNorm = normalizePathEntryForCompare(bundledBinDir, isWindows);
    const alreadyPresent = entries.some((entry) => normalizePathEntryForCompare(entry, isWindows) === targetNorm);
    if (!alreadyPresent) {
      entries.push(bundledBinDir);
    }
  }
  if (entries.length > 0 || pathKey in result) {
    result[pathKey] = entries.join(delimiter);
  }

  const configRegistry = options.configRegistry !== undefined
    ? options.configRegistry
    : readInstallerNpmRegistryBestEffort(result);
  const plan = resolveNpmRegistryPlan({
    env: result,
    configRegistry,
    ambientRegistry: options.ambientRegistry,
    locale: options.locale,
    timeZone: options.timeZone,
    preferMirror: options.preferMirror,
  });
  if (!plan.explicit && plan.shouldInjectChildEnv) {
    result[NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY] = plan.primary;
  }

  return result;
}

/**
 * Compute only override entries needed on top of `baseEnv` (for callers that pass
 * sparse override maps such as `SessionConfig.env`).
 */
export function buildBundledNodeToolchainEnvOverrides(
  extraEnv?: Record<string, string>,
  options: AugmentBundledNodeEnvOptions & { baseEnv?: NodeJS.ProcessEnv } = {},
): Record<string, string> {
  const baseEnv = options.baseEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const isWindows = platform === 'win32';
  const combined: NodeJS.ProcessEnv = { ...baseEnv, ...(extraEnv ?? {}) };
  const augmented = augmentEnvWithBundledNodeToolchain(combined, { ...options, platform });
  const overrides: Record<string, string> = { ...(extraEnv ?? {}) };

  const basePathInfo = extractDeduplicatedPathEntries(
    Object.fromEntries(Object.entries(combined).filter(([, v]) => typeof v === 'string') as Array<[string, string]>),
    isWindows,
  );
  const augmentedPathInfo = extractDeduplicatedPathEntries({ ...augmented }, isWindows);
  const basePathVal = basePathInfo.entries.join(basePathInfo.delimiter);
  const nextPathVal = augmentedPathInfo.entries.join(augmentedPathInfo.delimiter);
  if (nextPathVal && nextPathVal !== basePathVal) {
    if (isWindows) {
      for (const k of Object.keys(overrides)) {
        if (k.toUpperCase() === 'PATH' && k !== augmentedPathInfo.pathKey) {
          delete overrides[k];
        }
      }
    }
    overrides[augmentedPathInfo.pathKey] = nextPathVal;
  }

  const registryVal = augmented[NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY];
  if (
    typeof registryVal === 'string'
    && registryVal.length > 0
    && combined[NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY] === undefined
    && !Object.keys(combined).some((k) => k.toUpperCase() === 'NPM_CONFIG_REGISTRY')
  ) {
    overrides[NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY] = registryVal;
  }

  return overrides;
}
