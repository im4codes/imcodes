import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  findNonEmptyEnvEntryCaseInsensitive,
  INSTALLER_CONFIG_BASENAME,
  NPM_REGISTRY_ENV_KEYS,
  resolveNpmRegistryPlan,
} from '../../shared/npm-registry.js';
import { getWindowsEnvValue } from '../agent/transport-paths.js';
import { imcodesStateDir } from './imcodes-state-dir.js';
import { resolveNpmCliJs, resolveNpxCliJs } from './npm-cli-paths.mjs';
import { resolveWindowsCrtFallbackDir } from './windows-crt-fallback.js';

const BUNDLE_FILES_MARKER = 'daemon-runtime.files.json';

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
  /** Force moving the bundled bin dir to the very end even if layout markers are absent. */
  forceAppendBundledLast?: boolean;
  /** Optional override for Windows `%SystemRoot%` when checking System32 CRT completeness. */
  systemRoot?: string;
  /** Optional override for PC App `resources/` directory containing Microsoft VC++ CRT DLLs. */
  pcAppResourcesDir?: string;
  /** Optional override for IM.codes state directory used to materialize isolated `vc-crt/`. */
  stateDir?: string;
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

function getPlatformPathKeys(env: Readonly<Record<string, string | undefined>>, isWindows: boolean): string[] {
  if (!isWindows) {
    return typeof env.PATH === 'string' ? ['PATH'] : [];
  }
  return Object.keys(env).filter((k) => k.toUpperCase() === 'PATH' && typeof env[k] === 'string');
}

function chooseWindowsCanonicalPathKey(
  env: Readonly<Record<string, string | undefined>>,
  preferredKey?: string,
): string {
  if (preferredKey) return preferredKey;
  const keys = getPlatformPathKeys(env, true);
  if (keys.length === 1) return keys[0]!;
  return 'PATH';
}

function extractPlatformPathEntries(
  env: Record<string, string>,
  isWindows: boolean,
  options: { mutate?: boolean; preferredKey?: string } = {},
): { pathKey: string; delimiter: string; entries: string[]; keyCount: number } {
  const delimiter = isWindows ? ';' : ':';
  const pathKeys = getPlatformPathKeys(env, isWindows);
  const canonicalKey = isWindows
    ? chooseWindowsCanonicalPathKey(env, options.preferredKey)
    : 'PATH';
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
    if (options.mutate && key !== canonicalKey) {
      delete env[key];
    }
  }

  return { pathKey: canonicalKey, delimiter, entries, keyCount: pathKeys.length };
}

function resolveDirWithRealpath(dirPath: string): string[] {
  const out = [dirPath];
  try {
    const real = realpathSync(dirPath);
    if (real && real !== dirPath) out.push(real);
  } catch {
    // ignore unresolved symlinks or synthetic test paths
  }
  return out;
}

/**
 * Return true when `binDir` belongs to a standalone IM.codes `daemon-runtime` bundle
 * (identified via `daemon-runtime.files.json` or `package/package.json` + `package/dist/src/index.js`).
 */
export function isStandaloneDaemonRuntimeBinDir(
  binDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!binDir) return false;
  const trimmed = binDir.trim();
  if (!trimmed) return false;
  const usesWinDrive = platform === 'win32' && /^[A-Za-z]:\\/.test(trimmed);
  const pathMod = usesWinDrive ? path.win32 : path;
  const bundleRoot = platform === 'win32' ? trimmed : pathMod.dirname(trimmed);
  if (!bundleRoot) return false;
  try {
    if (existsSync(pathMod.join(bundleRoot, BUNDLE_FILES_MARKER))) {
      return true;
    }
    if (
      existsSync(pathMod.join(bundleRoot, 'package', 'package.json'))
      && existsSync(pathMod.join(bundleRoot, 'package', 'dist', 'src', 'index.js'))
    ) {
      return true;
    }
  } catch {
    // ignore unreadable paths
  }
  return false;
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

function applyBundledDirPlacement(
  entries: string[],
  bundledBinDir: string,
  platform: NodeJS.Platform,
  forceAppendBundledLast?: boolean,
): string[] {
  const isWindows = platform === 'win32';
  const isStandalone = forceAppendBundledLast === true
    || (bundledBinDir ? isStandaloneDaemonRuntimeBinDir(bundledBinDir, platform) : false);

  const equivNorms = new Set<string>();
  if (bundledBinDir) {
    for (const dir of resolveDirWithRealpath(bundledBinDir)) {
      equivNorms.add(normalizePathEntryForCompare(dir, isWindows));
    }
  }

  // Filter any standalone daemon-runtime bin directories (and symlinks/realpath aliases
  // of the active bundled dir when standalone) out of earlier PATH slots so system/user/
  // APPDATA installs always take precedence over standalone daemon-runtime shims.
  const regularEntries: string[] = [];
  const otherStandaloneEntries: string[] = [];
  for (const entry of entries) {
    const entryNorms = resolveDirWithRealpath(entry).map((dir) => normalizePathEntryForCompare(dir, isWindows));
    const entryIsStandalone = isStandaloneDaemonRuntimeBinDir(entry, platform);
    if (isStandalone && entryNorms.some((norm) => equivNorms.has(norm))) {
      continue;
    }
    if (entryIsStandalone) {
      otherStandaloneEntries.push(entry);
      continue;
    }
    regularEntries.push(entry);
  }

  const next = [...regularEntries];
  const emittedNorms = new Set<string>();
  const recordEmitted = (candidate: string): void => {
    for (const dir of resolveDirWithRealpath(candidate)) {
      emittedNorms.add(normalizePathEntryForCompare(dir, isWindows));
    }
  };
  for (const item of next) recordEmitted(item);

  if (bundledBinDir) {
    const targetNorms = resolveDirWithRealpath(bundledBinDir).map((dir) => normalizePathEntryForCompare(dir, isWindows));
    if (!targetNorms.some((norm) => emittedNorms.has(norm))) {
      next.push(bundledBinDir);
      recordEmitted(bundledBinDir);
    }
  }
  for (const stale of otherStandaloneEntries) {
    const staleNorms = resolveDirWithRealpath(stale).map((dir) => normalizePathEntryForCompare(dir, isWindows));
    if (!staleNorms.some((norm) => emittedNorms.has(norm))) {
      next.push(stale);
      recordEmitted(stale);
    }
  }
  return next;
}

/**
 * Augment a child environment with:
 *   1. Standalone bundled Node/npm/npx directory placed strictly at the END of PATH
 *      (demoting any pre-existing standalone daemon-runtime `current/bin` or `releases/.../bin`
 *      after system and user dirs).
 *   2. Case-insensitive Windows `Path`/`PATH` deduplication (POSIX keeps exact `PATH` only).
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

  const { pathKey, delimiter, entries } = extractPlatformPathEntries(result, isWindows, { mutate: true });
  const bundledBinDir = resolveBundledNodeBinDir({
    nodeExecPath: options.nodeExecPath,
    env: result,
    platform,
  });

  const orderedEntries = applyBundledDirPlacement(
    entries,
    bundledBinDir,
    platform,
    options.forceAppendBundledLast,
  );
  if (isWindows) {
    const crtFallbackDir = resolveWindowsCrtFallbackDir({
      platform,
      env: result,
      nodeExecPath: options.nodeExecPath,
      systemRoot: options.systemRoot,
      pcAppResourcesDir: options.pcAppResourcesDir,
      stateDir: options.stateDir,
    });
    if (crtFallbackDir) {
      const crtNorm = normalizePathEntryForCompare(crtFallbackDir, true);
      if (!orderedEntries.some((entry) => normalizePathEntryForCompare(entry, true) === crtNorm)) {
        orderedEntries.push(crtFallbackDir);
      }
    }
  }
  if (orderedEntries.length > 0 || pathKey in result) {
    result[pathKey] = orderedEntries.join(delimiter);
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
 * Compute sparse override entries needed on top of `baseEnv` (e.g. for `SessionConfig.env`,
 * `tmux new-session -e`, or `respawn-pane` shell exports).
 *
 * Ensures:
 *  - Windows `Path`/`PATH` overrides never emit opposite-case dual keys when merged onto `baseEnv`.
 *  - POSIX never treats non-standard `Path` as `PATH`.
 *  - Standalone `daemon-runtime` PATH entries are demoted after system/user/extra dirs.
 *  - Active or fallback `npm_config_registry` is forwarded into child/mux overrides when `baseEnv`
 *    already holds it (e.g. from daemon startup) so pre-existing `tmux` servers inherit it.
 */
export function buildBundledNodeToolchainEnvOverrides(
  extraEnv?: Record<string, string>,
  options: AugmentBundledNodeEnvOptions & { baseEnv?: NodeJS.ProcessEnv } = {},
): Record<string, string> {
  const baseEnv = options.baseEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const isWindows = platform === 'win32';

  const baseStrings: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === 'string') baseStrings[k] = v;
  }
  const extraStrings: Record<string, string> = {};
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string') extraStrings[k] = v;
    }
  }

  const basePathInfo = extractPlatformPathEntries(baseStrings, isWindows);
  const extraPathInfo = extractPlatformPathEntries(extraStrings, isWindows);
  const extraHasPath = extraPathInfo.keyCount > 0;

  // Build effective combined env: copy all non-PATH extra keys over base first,
  // then apply platform-appropriate PATH replacement semantics.
  const combined: Record<string, string> = { ...baseStrings };
  const extraRegistry = findNonEmptyEnvEntryCaseInsensitive(
    extraStrings,
    NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY,
  );
  for (const [k, v] of Object.entries(extraStrings)) {
    if (isWindows ? k.toUpperCase() === 'PATH' : k === 'PATH') continue;
    combined[k] = v;
  }
  if (extraRegistry) {
    for (const k of Object.keys(combined)) {
      if (k.toLowerCase() === NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY && k !== extraRegistry.key) {
        delete combined[k];
      }
    }
    combined[extraRegistry.key] = extraRegistry.value;
  }

  const overrides: Record<string, string> = { ...extraStrings };
  const targetPathKey = isWindows
    ? (basePathInfo.keyCount === 1 ? basePathInfo.pathKey : extraPathInfo.pathKey || 'PATH')
    : 'PATH';

  if (extraHasPath) {
    if (isWindows) {
      for (const k of Object.keys(combined)) {
        if (k.toUpperCase() === 'PATH') delete combined[k];
      }
      for (const k of Object.keys(overrides)) {
        if (k.toUpperCase() === 'PATH') delete overrides[k];
      }
    } else {
      delete combined.PATH;
      delete overrides.PATH;
    }
    combined[targetPathKey] = extraPathInfo.entries.join(extraPathInfo.delimiter);
  }

  const augmented = augmentEnvWithBundledNodeToolchain(combined, { ...options, platform });
  const augmentedPathInfo = extractPlatformPathEntries({ ...augmented }, isWindows, {
    preferredKey: targetPathKey,
  });
  const baseRawPath = basePathInfo.entries.join(basePathInfo.delimiter);
  const nextPathVal = augmentedPathInfo.entries.join(augmentedPathInfo.delimiter);

  if (
    extraHasPath
    || basePathInfo.keyCount > 1
    || (nextPathVal.length > 0 && nextPathVal !== baseRawPath)
  ) {
    overrides[targetPathKey] = nextPathVal;
  }

  // Forward registry into sparse overrides unless `extraEnv` already specifies a non-empty registry.
  if (!extraRegistry) {
    const baseRegistry = findNonEmptyEnvEntryCaseInsensitive(
      baseStrings,
      NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY,
    );
    const targetEntry = baseRegistry ?? (
      typeof augmented[NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY] === 'string'
      && augmented[NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY].length > 0
        ? {
            key: NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY,
            value: augmented[NPM_REGISTRY_ENV_KEYS.NPM_CONFIG_REGISTRY]!,
          }
        : undefined
    );
    if (targetEntry) {
      for (const k of Object.keys(overrides)) {
        if (k.toUpperCase() === 'NPM_CONFIG_REGISTRY' && k !== targetEntry.key) {
          delete overrides[k];
        }
      }
      overrides[targetEntry.key] = targetEntry.value;
    }
  }

  return overrides;
}
