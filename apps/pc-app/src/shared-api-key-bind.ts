import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_API_KEY_BIND_JSON_PATH = path.join(THIS_DIR, 'shared-api-key-bind.json');

export interface SharedApiKeyBindValues {
  API_KEY_SCOPE_BIND_ONLY: string;
  EPHEMERAL_BIND_TOKEN_ROUTE: string;
  USER_API_KEYS_ROUTE: string;
}

let cachedValues: SharedApiKeyBindValues | null = null;
const compiledSourceCache = new Map<
  string,
  { mtimeMs: number; size: number; result: SharedApiKeyBindValues }
>();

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

/**
 * Compile and load shared API key & bind constants directly from `shared/api-key-bind.ts`
 * so `apps/pc-app` keeps `shared/api-key-bind.ts` as the single source of truth.
 */
export function loadSharedApiKeyBindFromSharedTs(sharedSourcePath?: string): SharedApiKeyBindValues {
  const sourcePath = resolveSharedApiKeyBindSourcePath(sharedSourcePath);
  if (!sourcePath) {
    throw new Error('Unable to locate shared/api-key-bind.ts');
  }
  const absSourcePath = path.resolve(sourcePath);
  const stat = statSync(absSourcePath);
  const cached = compiledSourceCache.get(absSourcePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.result;
  }

  const req = createRequire(import.meta.url);
  const ts = req('typescript') as typeof import('typescript');
  const sharedDir = path.dirname(sourcePath);
  const tempDir = mkdtempSync(path.join(tmpdir(), 'imcodes-pc-app-shared-'));
  try {
    const program = ts.createProgram([sourcePath], {
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      rootDir: sharedDir,
      outDir: tempDir,
      resolveJsonModule: true,
      esModuleInterop: true,
      skipLibCheck: true,
    });
    const emitResult = program.emit();
    const compiledEntry = path.join(tempDir, `${path.basename(sourcePath, '.ts')}.js`);
    if (emitResult.emitSkipped || !existsSync(compiledEntry)) {
      throw new Error(`Failed to compile ${sourcePath}`);
    }
    for (const sourceFile of program.getSourceFiles()) {
      if (!sourceFile.fileName.endsWith('.json')) continue;
      const rel = path.relative(sharedDir, sourceFile.fileName);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const destPath = path.join(tempDir, rel);
      if (!existsSync(destPath)) {
        mkdirSync(path.dirname(destPath), { recursive: true });
        writeFileSync(destPath, readFileSync(sourceFile.fileName));
      }
    }
    const tempPkgPath = path.join(tempDir, 'package.json');
    writeFileSync(tempPkgPath, JSON.stringify({ type: 'commonjs' }), 'utf8');
    const loaded = createRequire(tempPkgPath)(`./${path.basename(compiledEntry)}`) as SharedApiKeyBindJsonPayload;
    const result = parseSharedApiKeyBindPayload(loaded, sourcePath);
    compiledSourceCache.set(absSourcePath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      result,
    });
    return result;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function loadApiKeyScopeBindOnlyFromSharedTs(sharedSourcePath?: string): string {
  return loadSharedApiKeyBindFromSharedTs(sharedSourcePath).API_KEY_SCOPE_BIND_ONLY;
}

/**
 * Emit `shared-api-key-bind.json` into `dist/src/` during PC App build so packaged
 * Electron bundles resolve the shared constants without `shared/` or `typescript`.
 */
export function writePcAppSharedApiKeyBindJson({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-api-key-bind.json'),
  sharedSourcePath,
}: WriteSharedApiKeyBindOptions = {}): SharedApiKeyBindValues {
  const payload = loadSharedApiKeyBindFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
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
