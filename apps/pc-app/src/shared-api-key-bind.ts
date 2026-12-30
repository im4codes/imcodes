import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSharedTsToStandaloneCjs } from './shared-cjs-bundle.ts';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_API_KEY_BIND_JSON_PATH = path.join(THIS_DIR, 'shared-api-key-bind.json');
export const DEFAULT_SHARED_API_KEY_BIND_CJS_PATH = path.join(THIS_DIR, 'shared-api-key-bind.cjs');

export interface SharedApiKeyBindValues {
  API_KEY_SCOPE_BIND_ONLY: string;
  EPHEMERAL_BIND_TOKEN_ROUTE: string;
  USER_API_KEYS_ROUTE: string;
}

let cachedValues: SharedApiKeyBindValues | null = null;

interface SharedApiKeyBindJsonPayload {
  API_KEY_SCOPE_BIND_ONLY?: unknown;
  EPHEMERAL_BIND_TOKEN_ROUTE?: unknown;
  USER_API_KEYS_ROUTE?: unknown;
}

export interface ResolveSharedApiKeyBindOptions {
  generatedJsonPath?: string;
  sharedSourcePath?: string;
}

export interface WriteSharedApiKeyBindOptions {
  outFile?: string;
  cjsOutFile?: string;
  sharedSourcePath?: string;
}

function resolveSharedApiKeyBindSourcePath(explicitPath?: string): string | null {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : null;
  }
  const candidates = [
    path.resolve(THIS_DIR, '..', '..', '..', 'shared', 'api-key-bind.ts'),
    path.resolve(THIS_DIR, '..', '..', '..', '..', 'shared', 'api-key-bind.ts'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function validateNonEmptyString(value: unknown, fieldName: string, sourceLabel: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${fieldName} value in ${sourceLabel}`);
  }
  return value;
}

function parseSharedApiKeyBindPayload(
  payload: SharedApiKeyBindJsonPayload | null | undefined,
  sourceLabel: string,
): SharedApiKeyBindValues {
  return {
    API_KEY_SCOPE_BIND_ONLY: validateNonEmptyString(
      payload?.API_KEY_SCOPE_BIND_ONLY,
      'API_KEY_SCOPE_BIND_ONLY',
      sourceLabel,
    ),
    EPHEMERAL_BIND_TOKEN_ROUTE: validateNonEmptyString(
      payload?.EPHEMERAL_BIND_TOKEN_ROUTE,
      'EPHEMERAL_BIND_TOKEN_ROUTE',
      sourceLabel,
    ),
    USER_API_KEYS_ROUTE: validateNonEmptyString(
      payload?.USER_API_KEYS_ROUTE,
      'USER_API_KEYS_ROUTE',
      sourceLabel,
    ),
  };
}

function compileSharedApiKeyBindFromSharedTs(sharedSourcePath?: string): {
  values: SharedApiKeyBindValues;
  cjsContent: string;
} {
  const sourcePath = resolveSharedApiKeyBindSourcePath(sharedSourcePath);
  if (!sourcePath) {
    throw new Error('Unable to locate shared/api-key-bind.ts');
  }
  const bundled = compileSharedTsToStandaloneCjs<SharedApiKeyBindJsonPayload>({
    sourcePath,
    tempPrefix: 'imcodes-pc-app-shared-',
  });
  return {
    values: parseSharedApiKeyBindPayload(bundled.loaded, sourcePath),
    cjsContent: bundled.cjsContent,
  };
}

/**
 * Compile and load shared API key & bind constants directly from `shared/api-key-bind.ts`
 * so `apps/pc-app` keeps `shared/api-key-bind.ts` as the single source of truth.
 */
export function loadSharedApiKeyBindFromSharedTs(sharedSourcePath?: string): SharedApiKeyBindValues {
  return compileSharedApiKeyBindFromSharedTs(sharedSourcePath).values;
}

export function loadApiKeyScopeBindOnlyFromSharedTs(sharedSourcePath?: string): string {
  return loadSharedApiKeyBindFromSharedTs(sharedSourcePath).API_KEY_SCOPE_BIND_ONLY;
}

/**
 * Emit `shared-api-key-bind.json` and standalone `shared-api-key-bind.cjs` into `dist/src/`
 * during PC App build so packaged Electron bundles resolve the shared constants without `shared/` or `typescript`.
 */
export function writePcAppSharedApiKeyBindJson({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-api-key-bind.json'),
  cjsOutFile = path.join(path.dirname(outFile), 'shared-api-key-bind.cjs'),
  sharedSourcePath,
}: WriteSharedApiKeyBindOptions = {}): SharedApiKeyBindValues {
  const { values, cjsContent } = compileSharedApiKeyBindFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(values, null, 2)}\n`, 'utf8');
  mkdirSync(path.dirname(cjsOutFile), { recursive: true });
  writeFileSync(cjsOutFile, cjsContent, 'utf8');
  return values;
}

/**
 * Resolve shared API key / bind constants from `dist/src/shared-api-key-bind.json`
 * when packaged/built, or directly from `shared/api-key-bind.ts` when running unbuilt source.
 */
export function getSharedApiKeyBindValues(options?: ResolveSharedApiKeyBindOptions): SharedApiKeyBindValues {
  const hasOverrides = Boolean(options?.generatedJsonPath || options?.sharedSourcePath);
  if (!hasOverrides && cachedValues) {
    return cachedValues;
  }

  const jsonPath = options?.generatedJsonPath ?? DEFAULT_SHARED_API_KEY_BIND_JSON_PATH;
  let resolved: SharedApiKeyBindValues;
  if (existsSync(jsonPath)) {
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as SharedApiKeyBindJsonPayload;
    resolved = parseSharedApiKeyBindPayload(parsed, jsonPath);
  } else {
    resolved = loadSharedApiKeyBindFromSharedTs(options?.sharedSourcePath);
  }

  if (!hasOverrides) {
    cachedValues = resolved;
  }
  return resolved;
}

export function getApiKeyScopeBindOnly(options?: ResolveSharedApiKeyBindOptions): string {
  return getSharedApiKeyBindValues(options).API_KEY_SCOPE_BIND_ONLY;
}

export function getEphemeralBindTokenRoute(options?: ResolveSharedApiKeyBindOptions): string {
  return getSharedApiKeyBindValues(options).EPHEMERAL_BIND_TOKEN_ROUTE;
}

export function getUserApiKeysRoute(options?: ResolveSharedApiKeyBindOptions): string {
  return getSharedApiKeyBindValues(options).USER_API_KEYS_ROUTE;
}

export function resetSharedApiKeyBindCacheForTests(): void {
  cachedValues = null;
}
