import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  PC_APP_AUTO_UPDATE_STATE as SharedPcAppAutoUpdateStateMap,
  PC_APP_UPDATER_CHANNELS as SharedPcAppUpdaterChannelsMap,
  PcAppAutoUpdateProgress,
  PcAppAutoUpdateState,
  PcAppAutoUpdateStatus,
} from '../dist/shared-types/pc-app-updater.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_PC_APP_UPDATER_JSON_PATH = path.join(THIS_DIR, 'shared-pc-app-updater.json');
export const DEFAULT_SHARED_PC_APP_UPDATER_DTS_PATH = path.resolve(
  THIS_DIR,
  '..',
  'dist',
  'shared-types',
  'pc-app-updater.d.ts',
);

export type { PcAppAutoUpdateProgress, PcAppAutoUpdateState, PcAppAutoUpdateStatus };
export type PcAppAutoUpdateStateMap = typeof SharedPcAppAutoUpdateStateMap;
export type PcAppUpdaterChannelsMap = typeof SharedPcAppUpdaterChannelsMap;

export interface SharedPcAppUpdaterValues {
  PC_APP_AUTO_UPDATE_STATE: PcAppAutoUpdateStateMap;
  PC_APP_UPDATER_CHANNELS: PcAppUpdaterChannelsMap;
  PC_APP_INSTALLING_RENDER_DELAY_MS: number;
  PC_APP_PROGRESS_BAR_INDETERMINATE: number;
  PC_APP_PROGRESS_BAR_CLEAR: number;
}

interface RawSharedPcAppUpdaterPayload {
  PC_APP_AUTO_UPDATE_STATE?: Record<string, unknown>;
  PC_APP_UPDATER_CHANNELS?: Record<string, unknown>;
  PC_APP_INSTALLING_RENDER_DELAY_MS?: unknown;
  PC_APP_PROGRESS_BAR_INDETERMINATE?: unknown;
  PC_APP_PROGRESS_BAR_CLEAR?: unknown;
}

interface CompiledSharedPcAppUpdaterResult {
  values: SharedPcAppUpdaterValues;
  dtsContent: string;
}

let cachedValues: SharedPcAppUpdaterValues | null = null;
const compiledSourceCache = new Map<
  string,
  { mtimeMs: number; size: number; result: CompiledSharedPcAppUpdaterResult }
>();

function resolveSharedSourcePath(explicitPath?: string): string | null {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : null;
  }
  const candidates = [
    path.resolve(THIS_DIR, '..', '..', '..', 'shared', 'pc-app-updater.ts'),
    path.resolve(THIS_DIR, '..', '..', '..', '..', 'shared', 'pc-app-updater.ts'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function assertFiniteNumber(value: unknown, field: string, sourceLabel: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid ${field} value in ${sourceLabel}`);
  }
  return value;
}

function freezeValidatedStringMap(
  raw: unknown,
  field: string,
  sourceLabel: string,
): Readonly<Record<string, string>> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid ${field} object in ${sourceLabel}`);
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error(`Empty ${field} object in ${sourceLabel}`);
  }
  const frozen: Record<string, string> = {};
  const seenValues = new Set<string>();
  for (const [key, value] of entries) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Invalid ${field}.${key} value in ${sourceLabel}`);
    }
    if (seenValues.has(value)) {
      throw new Error(`Duplicate ${field}.${key} value "${value}" in ${sourceLabel}`);
    }
    seenValues.add(value);
    frozen[key] = value;
  }
  return Object.freeze(frozen);
}

function parseSharedPayload(
  payload: RawSharedPcAppUpdaterPayload | null | undefined,
  sourceLabel: string,
): SharedPcAppUpdaterValues {
  return {
    PC_APP_AUTO_UPDATE_STATE: freezeValidatedStringMap(
      payload?.PC_APP_AUTO_UPDATE_STATE,
      'PC_APP_AUTO_UPDATE_STATE',
      sourceLabel,
    ) as unknown as PcAppAutoUpdateStateMap,
    PC_APP_UPDATER_CHANNELS: freezeValidatedStringMap(
      payload?.PC_APP_UPDATER_CHANNELS,
      'PC_APP_UPDATER_CHANNELS',
      sourceLabel,
    ) as unknown as PcAppUpdaterChannelsMap,
    PC_APP_INSTALLING_RENDER_DELAY_MS: assertFiniteNumber(
      payload?.PC_APP_INSTALLING_RENDER_DELAY_MS,
      'PC_APP_INSTALLING_RENDER_DELAY_MS',
      sourceLabel,
    ),
    PC_APP_PROGRESS_BAR_INDETERMINATE: assertFiniteNumber(
      payload?.PC_APP_PROGRESS_BAR_INDETERMINATE,
      'PC_APP_PROGRESS_BAR_INDETERMINATE',
      sourceLabel,
    ),
    PC_APP_PROGRESS_BAR_CLEAR: assertFiniteNumber(
      payload?.PC_APP_PROGRESS_BAR_CLEAR,
      'PC_APP_PROGRESS_BAR_CLEAR',
      sourceLabel,
    ),
  };
}

function compileSharedPcAppUpdaterFromSharedTs(sharedSourcePath?: string): CompiledSharedPcAppUpdaterResult {
  const sourcePath = resolveSharedSourcePath(sharedSourcePath);
  if (!sourcePath) {
    throw new Error('Unable to locate shared/pc-app-updater.ts');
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
  const baseName = path.basename(sourcePath, '.ts');
  const tempDir = mkdtempSync(path.join(tmpdir(), 'imcodes-pc-app-updater-shared-'));
  try {
    const program = ts.createProgram([sourcePath], {
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      rootDir: sharedDir,
      outDir: tempDir,
      resolveJsonModule: true,
      declaration: true,
      esModuleInterop: true,
      skipLibCheck: true,
    });
    const emitResult = program.emit();
    const compiledEntry = path.join(tempDir, `${baseName}.js`);
    const compiledDts = path.join(tempDir, `${baseName}.d.ts`);
    if (emitResult.emitSkipped || !existsSync(compiledEntry) || !existsSync(compiledDts)) {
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
    writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({ type: 'commonjs' }), 'utf8');
    const loaded = createRequire(path.join(tempDir, 'package.json'))(`./${path.basename(compiledEntry)}`) as RawSharedPcAppUpdaterPayload;
    const result: CompiledSharedPcAppUpdaterResult = {
      values: parseSharedPayload(loaded, sourcePath),
      dtsContent: readFileSync(compiledDts, 'utf8'),
    };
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

/**
 * Compile and load shared updater constants directly from `shared/pc-app-updater.ts`
 * so `apps/pc-app` keeps `shared/pc-app-updater.ts` as its single source of truth.
 */
export function loadSharedPcAppUpdaterFromSharedTs(sharedSourcePath?: string): SharedPcAppUpdaterValues {
  return compileSharedPcAppUpdaterFromSharedTs(sharedSourcePath).values;
}

export function writePcAppSharedUpdaterJson({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-pc-app-updater.json'),
  dtsOutFile = path.resolve(path.dirname(outFile), '..', 'shared-types', 'pc-app-updater.d.ts'),
  sharedSourcePath,
}: {
  outFile?: string;
  dtsOutFile?: string;
  sharedSourcePath?: string;
} = {}): SharedPcAppUpdaterValues {
  const { values, dtsContent } = compileSharedPcAppUpdaterFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(values, null, 2)}\n`, 'utf8');
  mkdirSync(path.dirname(dtsOutFile), { recursive: true });
  writeFileSync(dtsOutFile, dtsContent, 'utf8');
  return values;
}

export function getSharedPcAppUpdaterValues(options?: {
  generatedJsonPath?: string;
  sharedSourcePath?: string;
}): SharedPcAppUpdaterValues {
  const hasOverrides = Boolean(options?.generatedJsonPath || options?.sharedSourcePath);
  if (!hasOverrides && cachedValues) {
    return cachedValues;
  }
  const jsonPath = options?.generatedJsonPath ?? DEFAULT_SHARED_PC_APP_UPDATER_JSON_PATH;
  const sourcePath = !options?.generatedJsonPath && !options?.sharedSourcePath
    ? resolveSharedSourcePath()
    : null;
  const shouldReadJson = existsSync(jsonPath) && (
    Boolean(options?.generatedJsonPath)
    || (!options?.sharedSourcePath && (!sourcePath || statSync(jsonPath).mtimeMs >= statSync(sourcePath).mtimeMs))
  );
  const resolved = shouldReadJson
    ? parseSharedPayload(JSON.parse(readFileSync(jsonPath, 'utf8')) as RawSharedPcAppUpdaterPayload, jsonPath)
    : loadSharedPcAppUpdaterFromSharedTs(options?.sharedSourcePath);
  if (!hasOverrides) {
    cachedValues = resolved;
  }
  return resolved;
}

export const SHARED_PC_APP_UPDATER = getSharedPcAppUpdaterValues();
export const PC_APP_AUTO_UPDATE_STATE = SHARED_PC_APP_UPDATER.PC_APP_AUTO_UPDATE_STATE;
export const PC_APP_UPDATER_CHANNELS = SHARED_PC_APP_UPDATER.PC_APP_UPDATER_CHANNELS;
export const PC_APP_INSTALLING_RENDER_DELAY_MS = SHARED_PC_APP_UPDATER.PC_APP_INSTALLING_RENDER_DELAY_MS;
export const PC_APP_PROGRESS_BAR_INDETERMINATE = SHARED_PC_APP_UPDATER.PC_APP_PROGRESS_BAR_INDETERMINATE;
export const PC_APP_PROGRESS_BAR_CLEAR = SHARED_PC_APP_UPDATER.PC_APP_PROGRESS_BAR_CLEAR;
