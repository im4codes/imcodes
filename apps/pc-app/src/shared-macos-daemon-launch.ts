import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_MACOS_DAEMON_LAUNCH_CJS_PATH = path.join(THIS_DIR, 'shared-macos-daemon-launch.cjs');

interface RawSharedMacosDaemonLaunchModule {
  replacePlistProgramArguments?: (xml: string, args: readonly string[]) => string | undefined;
  xmlEscapeText?: (value: string) => string;
}

interface CompiledSharedMacosDaemonLaunchResult {
  cjsContent: string;
  replacePlistProgramArguments: (xml: string, args: readonly string[]) => string | undefined;
  xmlEscapeText: (value: string) => string;
}

let cachedResult: Omit<CompiledSharedMacosDaemonLaunchResult, 'cjsContent'> | null = null;
const compiledSourceCache = new Map<
  string,
  { mtimeMs: number; size: number; result: CompiledSharedMacosDaemonLaunchResult }
>();

function resolveSharedSourcePath(explicitPath?: string): string | null {
  if (explicitPath) return existsSync(explicitPath) ? explicitPath : null;
  const candidates = [
    path.resolve(THIS_DIR, '..', '..', '..', 'shared', 'macos-daemon-launch.ts'),
    path.resolve(THIS_DIR, '..', '..', '..', '..', 'shared', 'macos-daemon-launch.ts'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function assertExports(
  mod: RawSharedMacosDaemonLaunchModule,
  sourceLabel: string,
): Omit<CompiledSharedMacosDaemonLaunchResult, 'cjsContent'> {
  if (
    typeof mod.replacePlistProgramArguments !== 'function'
    || typeof mod.xmlEscapeText !== 'function'
  ) {
    throw new Error(`Missing macOS daemon launch helper exports in ${sourceLabel}`);
  }
  return {
    replacePlistProgramArguments: mod.replacePlistProgramArguments,
    xmlEscapeText: mod.xmlEscapeText,
  };
}

/**
 * Compile `shared/macos-daemon-launch.ts` directly so `apps/pc-app` reuses the
 * canonical LaunchAgent plist XML editing helpers without duplication.
 */
export function compileSharedMacosDaemonLaunchFromSharedTs(
  sharedSourcePath?: string,
): CompiledSharedMacosDaemonLaunchResult {
  const sourcePath = resolveSharedSourcePath(sharedSourcePath);
  if (!sourcePath) throw new Error('Unable to locate shared/macos-daemon-launch.ts');
  const absSourcePath = path.resolve(sourcePath);
  const stat = statSync(absSourcePath);
  const cached = compiledSourceCache.get(absSourcePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.result;
  }

  const req = createRequire(import.meta.url);
  const ts = req('typescript') as typeof import('typescript');
  const tempDir = mkdtempSync(path.join(tmpdir(), 'imcodes-pc-app-maclaunch-'));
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
    const compiledEntry = path.join(tempDir, 'macos-daemon-launch.js');
    if (emitResult.emitSkipped || !existsSync(compiledEntry)) {
      throw new Error(`Failed to compile ${sourcePath}`);
    }
    const cjsContent = readFileSync(compiledEntry, 'utf8');
    const cjsPath = path.join(tempDir, 'macos-daemon-launch.cjs');
    writeFileSync(cjsPath, cjsContent, 'utf8');
    const loaded = req(cjsPath) as RawSharedMacosDaemonLaunchModule;
    const result: CompiledSharedMacosDaemonLaunchResult = {
      cjsContent,
      ...assertExports(loaded, sourcePath),
    };
    compiledSourceCache.set(absSourcePath, { mtimeMs: stat.mtimeMs, size: stat.size, result });
    return result;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function writePcAppSharedMacosDaemonLaunchCjs({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-macos-daemon-launch.cjs'),
  sharedSourcePath,
}: {
  outFile?: string;
  sharedSourcePath?: string;
} = {}): void {
  const { cjsContent } = compileSharedMacosDaemonLaunchFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, cjsContent, 'utf8');
}

function resolveLoaded(): Omit<CompiledSharedMacosDaemonLaunchResult, 'cjsContent'> {
  if (cachedResult) return cachedResult;
  const sourcePath = resolveSharedSourcePath();
  const artifactFresh = existsSync(DEFAULT_SHARED_MACOS_DAEMON_LAUNCH_CJS_PATH) && (
    !sourcePath
    || statSync(DEFAULT_SHARED_MACOS_DAEMON_LAUNCH_CJS_PATH).mtimeMs >= statSync(sourcePath).mtimeMs
  );
  if (artifactFresh) {
    const loaded = createRequire(import.meta.url)(DEFAULT_SHARED_MACOS_DAEMON_LAUNCH_CJS_PATH) as RawSharedMacosDaemonLaunchModule;
    cachedResult = assertExports(loaded, DEFAULT_SHARED_MACOS_DAEMON_LAUNCH_CJS_PATH);
    return cachedResult;
  }
  const compiled = compileSharedMacosDaemonLaunchFromSharedTs(sourcePath ?? undefined);
  cachedResult = {
    replacePlistProgramArguments: compiled.replacePlistProgramArguments,
    xmlEscapeText: compiled.xmlEscapeText,
  };
  return cachedResult;
}

export function replacePlistProgramArguments(xml: string, args: readonly string[]): string | undefined {
  return resolveLoaded().replacePlistProgramArguments(xml, args);
}

export function xmlEscapeText(value: string): string {
  return resolveLoaded().xmlEscapeText(value);
}
