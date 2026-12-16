import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_API_KEY_BIND_JSON_PATH = path.join(THIS_DIR, 'shared-api-key-bind.json');

let cachedScopeBindOnly: string | null = null;

interface SharedApiKeyBindJsonPayload {
  API_KEY_SCOPE_BIND_ONLY?: unknown;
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

function validateNonEmptyScope(value: unknown, sourceLabel: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid API_KEY_SCOPE_BIND_ONLY value in ${sourceLabel}`);
  }
  return value;
}

/**
 * Compile and load `API_KEY_SCOPE_BIND_ONLY` directly from `shared/api-key-bind.ts`
 * so `apps/pc-app` keeps `shared/api-key-bind.ts` as the single source of truth.
 */
export function loadApiKeyScopeBindOnlyFromSharedTs(sharedSourcePath?: string): string {
  const sourcePath = resolveSharedApiKeyBindSourcePath(sharedSourcePath);
  if (!sourcePath) {
    throw new Error('Unable to locate shared/api-key-bind.ts');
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
      esModuleInterop: true,
      skipLibCheck: true,
    });
    const emitResult = program.emit();
    const compiledEntry = path.join(tempDir, `${path.basename(sourcePath, '.ts')}.js`);
    if (emitResult.emitSkipped || !existsSync(compiledEntry)) {
      throw new Error(`Failed to compile ${sourcePath}`);
    }
    const tempPkgPath = path.join(tempDir, 'package.json');
    writeFileSync(tempPkgPath, JSON.stringify({ type: 'commonjs' }), 'utf8');
    const loaded = createRequire(tempPkgPath)(`./${path.basename(compiledEntry)}`) as {
      API_KEY_SCOPE_BIND_ONLY?: unknown;
    };
    return validateNonEmptyScope(loaded?.API_KEY_SCOPE_BIND_ONLY, sourcePath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Emit `shared-api-key-bind.json` into `dist/src/` during PC App build so packaged
 * Electron bundles resolve the shared constant without `shared/` or `typescript`.
 */
export function writePcAppSharedApiKeyBindJson({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-api-key-bind.json'),
  sharedSourcePath,
}: WriteSharedApiKeyBindOptions = {}): { API_KEY_SCOPE_BIND_ONLY: string } {
  const scope = loadApiKeyScopeBindOnlyFromSharedTs(sharedSourcePath);
  const payload = { API_KEY_SCOPE_BIND_ONLY: scope };
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

/**
 * Resolve `API_KEY_SCOPE_BIND_ONLY` from the generated build artifact (`dist/src/shared-api-key-bind.json`)
 * when packaged/built, or directly from `shared/api-key-bind.ts` when running unbuilt source.
 */
export function getApiKeyScopeBindOnly(options?: ResolveSharedApiKeyBindOptions): string {
  const hasOverrides = Boolean(options?.generatedJsonPath || options?.sharedSourcePath);
  if (!hasOverrides && cachedScopeBindOnly) {
    return cachedScopeBindOnly;
  }

  const jsonPath = options?.generatedJsonPath ?? DEFAULT_SHARED_API_KEY_BIND_JSON_PATH;
  let resolved: string;
  if (existsSync(jsonPath)) {
    const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as SharedApiKeyBindJsonPayload;
    resolved = validateNonEmptyScope(parsed?.API_KEY_SCOPE_BIND_ONLY, jsonPath);
  } else {
    resolved = loadApiKeyScopeBindOnlyFromSharedTs(options?.sharedSourcePath);
  }

  if (!hasOverrides) {
    cachedScopeBindOnly = resolved;
  }
  return resolved;
}

export function resetSharedApiKeyBindCacheForTests(): void {
  cachedScopeBindOnly = null;
}
