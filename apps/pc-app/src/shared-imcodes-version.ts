import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_IMCODES_VERSION_CJS_PATH = path.join(THIS_DIR, 'shared-imcodes-version.cjs');

export interface ImcodesVersionParts {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

interface RawSharedImcodesVersionModule {
  parseImcodesVersion?: (version: string) => ImcodesVersionParts | null;
  compareImcodesVersions?: (a: string, b: string) => number | null;
  isImcodesVersionOutdated?: (current: string | null | undefined, target: string | null | undefined) => boolean;
}

interface CompiledSharedImcodesVersionResult {
  cjsContent: string;
  parseImcodesVersion: (version: string) => ImcodesVersionParts | null;
  compareImcodesVersions: (a: string, b: string) => number | null;
  isImcodesVersionOutdated: (current: string | null | undefined, target: string | null | undefined) => boolean;
}

let cachedResult: Omit<CompiledSharedImcodesVersionResult, 'cjsContent'> | null = null;
const compiledSourceCache = new Map<
  string,
  { mtimeMs: number; size: number; result: CompiledSharedImcodesVersionResult }
>();

function resolveSharedSourcePath(explicitPath?: string): string | null {
  if (explicitPath) return existsSync(explicitPath) ? explicitPath : null;
  const candidates = [
    path.resolve(THIS_DIR, '..', '..', '..', 'shared', 'imcodes-version.ts'),
    path.resolve(THIS_DIR, '..', '..', '..', '..', 'shared', 'imcodes-version.ts'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function assertExports(mod: RawSharedImcodesVersionModule, sourceLabel: string): Omit<CompiledSharedImcodesVersionResult, 'cjsContent'> {
  if (
    typeof mod.parseImcodesVersion !== 'function'
    || typeof mod.compareImcodesVersions !== 'function'
    || typeof mod.isImcodesVersionOutdated !== 'function'
  ) {
    throw new Error(`Missing version helper exports in ${sourceLabel}`);
  }
  return {
    parseImcodesVersion: mod.parseImcodesVersion,
    compareImcodesVersions: mod.compareImcodesVersions,
    isImcodesVersionOutdated: mod.isImcodesVersionOutdated,
  };
}

/**
 * Compile `shared/imcodes-version.ts` directly so `apps/pc-app` keeps a single
 * authoritative version parser/comparator with zero duplicated logic.
 */
export function compileSharedImcodesVersionFromSharedTs(
  sharedSourcePath?: string,
): CompiledSharedImcodesVersionResult {
  const sourcePath = resolveSharedSourcePath(sharedSourcePath);
  if (!sourcePath) throw new Error('Unable to locate shared/imcodes-version.ts');
  const absSourcePath = path.resolve(sourcePath);
  const stat = statSync(absSourcePath);
  const cached = compiledSourceCache.get(absSourcePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.result;
  }

  const req = createRequire(import.meta.url);
  const ts = req('typescript') as typeof import('typescript');
  const tempDir = mkdtempSync(path.join(tmpdir(), 'imcodes-pc-app-ver-'));
  try {
    const program = ts.createProgram([sourcePath], {
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      rootDir: path.dirname(sourcePath),
      outDir: tempDir,
      esModuleInterop: true,
      skipLibCheck: true,
    });
    const emitResult = program.emit();
    const compiledEntry = path.join(tempDir, 'imcodes-version.js');
    if (emitResult.emitSkipped || !existsSync(compiledEntry)) {
      throw new Error(`Failed to compile ${sourcePath}`);
    }
    const cjsContent = readFileSync(compiledEntry, 'utf8');
    const cjsPath = path.join(tempDir, 'imcodes-version.cjs');
    writeFileSync(cjsPath, cjsContent, 'utf8');
    const loaded = req(cjsPath) as RawSharedImcodesVersionModule;
    const result: CompiledSharedImcodesVersionResult = {
      cjsContent,
      ...assertExports(loaded, sourcePath),
    };
    compiledSourceCache.set(absSourcePath, { mtimeMs: stat.mtimeMs, size: stat.size, result });
    return result;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function writePcAppSharedImcodesVersionCjs({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-imcodes-version.cjs'),
  sharedSourcePath,
}: {
  outFile?: string;
  sharedSourcePath?: string;
} = {}): void {
  const { cjsContent } = compileSharedImcodesVersionFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, cjsContent, 'utf8');
}

function resolveLoaded(): Omit<CompiledSharedImcodesVersionResult, 'cjsContent'> {
  if (cachedResult) return cachedResult;
  const sourcePath = resolveSharedSourcePath();
  const artifactFresh = existsSync(DEFAULT_SHARED_IMCODES_VERSION_CJS_PATH) && (
    !sourcePath
    || statSync(DEFAULT_SHARED_IMCODES_VERSION_CJS_PATH).mtimeMs >= statSync(sourcePath).mtimeMs
  );
  if (artifactFresh) {
    const loaded = createRequire(import.meta.url)(DEFAULT_SHARED_IMCODES_VERSION_CJS_PATH) as RawSharedImcodesVersionModule;
    cachedResult = assertExports(loaded, DEFAULT_SHARED_IMCODES_VERSION_CJS_PATH);
    return cachedResult;
  }
  const compiled = compileSharedImcodesVersionFromSharedTs(sourcePath ?? undefined);
  cachedResult = {
    parseImcodesVersion: compiled.parseImcodesVersion,
    compareImcodesVersions: compiled.compareImcodesVersions,
    isImcodesVersionOutdated: compiled.isImcodesVersionOutdated,
  };
  return cachedResult;
}

export function parseImcodesVersion(version: string): ImcodesVersionParts | null {
  return resolveLoaded().parseImcodesVersion(version);
}

export function compareImcodesVersions(a: string, b: string): number | null {
  return resolveLoaded().compareImcodesVersions(a, b);
}

export function isImcodesVersionOutdated(
  current: string | null | undefined,
  target: string | null | undefined,
): boolean {
  return resolveLoaded().isImcodesVersionOutdated(current, target);
}
