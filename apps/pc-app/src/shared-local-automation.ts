import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  LOCAL_AUTOMATION_DEFAULTS as SharedLocalAutomationDefaultsMap,
  PC_APP_LOCAL_AUTOMATION_CHANNELS as SharedLocalAutomationChannelsMap,
  LocalAutomationAction,
  LocalAutomationActionResult,
  LocalAutomationBluetoothConfig,
  LocalAutomationBtLockMode,
  LocalAutomationCommandResult,
  LocalAutomationConfig,
  LocalAutomationDetectionMode,
  LocalAutomationDetectionSource,
  LocalAutomationMatchMode,
  LocalAutomationNotifySessionEvent,
  LocalAutomationPhoneGestureKind,
  LocalAutomationPhoneKeywordRule,
  LocalAutomationPhonePlatform,
  LocalAutomationProximityErrorCode,
  LocalAutomationProximityPairQrResult,
  LocalAutomationRecognizedTextEntry,
  LocalAutomationRuleStatus,
  LocalAutomationScanRegion,
  LocalAutomationScreenOrientation,
  LocalAutomationState,
  LocalAutomationUnavailableReason,
  LocalAutomationUnlockBlockReason,
  LocalProximityUnlockReadiness,
  PairedBluetoothDeviceInfo,
  ConnectedPhoneDeviceInfo,
} from '../dist/shared-types/local-automation.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_LOCAL_AUTOMATION_JSON_PATH = path.join(THIS_DIR, 'shared-local-automation.json');
export const DEFAULT_SHARED_LOCAL_AUTOMATION_CJS_PATH = path.join(THIS_DIR, 'shared-local-automation.cjs');
export const DEFAULT_SHARED_LOCAL_AUTOMATION_DTS_PATH = path.resolve(
  THIS_DIR,
  '..',
  'dist',
  'shared-types',
  'local-automation.d.ts',
);

export type {
  ConnectedPhoneDeviceInfo,
  LocalAutomationAction,
  LocalAutomationActionResult,
  LocalAutomationBluetoothConfig,
  LocalAutomationBtLockMode,
  LocalAutomationCommandResult,
  LocalAutomationConfig,
  LocalAutomationDetectionMode,
  LocalAutomationDetectionSource,
  LocalAutomationMatchMode,
  LocalAutomationNotifySessionEvent,
  LocalAutomationPhoneGestureKind,
  LocalAutomationPhoneKeywordRule,
  LocalAutomationPhonePlatform,
  LocalAutomationProximityErrorCode,
  LocalAutomationProximityPairQrResult,
  LocalAutomationRecognizedTextEntry,
  LocalAutomationRuleStatus,
  LocalAutomationScanRegion,
  LocalAutomationScreenOrientation,
  LocalAutomationState,
  LocalAutomationUnavailableReason,
  LocalAutomationUnlockBlockReason,
  LocalProximityUnlockReadiness,
  PairedBluetoothDeviceInfo,
};
export type LocalAutomationChannelsMap = typeof SharedLocalAutomationChannelsMap;
export type LocalAutomationDefaultsMap = typeof SharedLocalAutomationDefaultsMap;

export interface SharedLocalAutomationValues {
  PC_APP_LOCAL_AUTOMATION_CHANNELS: LocalAutomationChannelsMap;
  LOCAL_AUTOMATION_OPEN_EVENT: string;
  LOCAL_AUTOMATION_OPEN_PENDING_KEY: string;
  LOCAL_AUTOMATION_DEFAULTS: LocalAutomationDefaultsMap;
}

interface RawSharedLocalAutomationModule {
  PC_APP_LOCAL_AUTOMATION_CHANNELS?: Record<string, unknown>;
  LOCAL_AUTOMATION_OPEN_EVENT?: unknown;
  LOCAL_AUTOMATION_OPEN_PENDING_KEY?: unknown;
  LOCAL_AUTOMATION_DEFAULTS?: Record<string, unknown>;
  createDefaultLocalAutomationConfig?: () => LocalAutomationConfig;
  createDefaultBluetoothConfig?: () => LocalAutomationBluetoothConfig;
}

interface CompiledSharedLocalAutomationResult {
  values: SharedLocalAutomationValues;
  cjsContent: string;
  dtsContent: string;
  createDefaultLocalAutomationConfig: () => LocalAutomationConfig;
  createDefaultBluetoothConfig: () => LocalAutomationBluetoothConfig;
}

let cachedValues: SharedLocalAutomationValues | null = null;
let cachedCreateDefaultConfig: (() => LocalAutomationConfig) | null = null;
let cachedCreateDefaultBluetoothConfig: (() => LocalAutomationBluetoothConfig) | null = null;
const compiledSourceCache = new Map<
  string,
  { mtimeMs: number; size: number; result: CompiledSharedLocalAutomationResult }
>();

function resolveSharedSourcePath(explicitPath?: string): string | null {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : null;
  }
  const candidates = [
    path.resolve(THIS_DIR, '..', '..', '..', 'shared', 'local-automation.ts'),
    path.resolve(THIS_DIR, '..', '..', '..', '..', 'shared', 'local-automation.ts'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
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
  payload: RawSharedLocalAutomationModule | null | undefined,
  sourceLabel: string,
): SharedLocalAutomationValues {
  const openEvent = typeof payload?.LOCAL_AUTOMATION_OPEN_EVENT === 'string' && payload.LOCAL_AUTOMATION_OPEN_EVENT.trim()
    ? payload.LOCAL_AUTOMATION_OPEN_EVENT.trim()
    : null;
  if (!openEvent) {
    throw new Error(`Invalid LOCAL_AUTOMATION_OPEN_EVENT in ${sourceLabel}`);
  }
  const openPendingKey = typeof payload?.LOCAL_AUTOMATION_OPEN_PENDING_KEY === 'string'
    && payload.LOCAL_AUTOMATION_OPEN_PENDING_KEY.trim()
    ? payload.LOCAL_AUTOMATION_OPEN_PENDING_KEY.trim()
    : null;
  if (!openPendingKey) {
    throw new Error(`Invalid LOCAL_AUTOMATION_OPEN_PENDING_KEY in ${sourceLabel}`);
  }
  if (!payload?.LOCAL_AUTOMATION_DEFAULTS || typeof payload.LOCAL_AUTOMATION_DEFAULTS !== 'object') {
    throw new Error(`Invalid LOCAL_AUTOMATION_DEFAULTS in ${sourceLabel}`);
  }
  return {
    PC_APP_LOCAL_AUTOMATION_CHANNELS: freezeValidatedStringMap(
      payload.PC_APP_LOCAL_AUTOMATION_CHANNELS,
      'PC_APP_LOCAL_AUTOMATION_CHANNELS',
      sourceLabel,
    ) as unknown as LocalAutomationChannelsMap,
    LOCAL_AUTOMATION_OPEN_EVENT: openEvent,
    LOCAL_AUTOMATION_OPEN_PENDING_KEY: openPendingKey,
    LOCAL_AUTOMATION_DEFAULTS: Object.freeze({ ...payload.LOCAL_AUTOMATION_DEFAULTS }) as unknown as LocalAutomationDefaultsMap,
  };
}

function compileSharedLocalAutomationFromSharedTs(sharedSourcePath?: string): CompiledSharedLocalAutomationResult {
  const sourcePath = resolveSharedSourcePath(sharedSourcePath);
  if (!sourcePath) {
    throw new Error('Unable to locate shared/local-automation.ts');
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
  const tempDir = mkdtempSync(path.join(tmpdir(), 'imcodes-local-automation-shared-'));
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
    writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({ type: 'commonjs' }), 'utf8');
    const cjsContent = readFileSync(compiledEntry, 'utf8');
    const loaded = createRequire(path.join(tempDir, 'package.json'))(`./${path.basename(compiledEntry)}`) as RawSharedLocalAutomationModule;
    if (
      typeof loaded.createDefaultLocalAutomationConfig !== 'function'
      || typeof loaded.createDefaultBluetoothConfig !== 'function'
    ) {
      throw new Error(`Missing default factory functions in ${sourcePath}`);
    }
    const result: CompiledSharedLocalAutomationResult = {
      values: parseSharedPayload(loaded, sourcePath),
      cjsContent,
      dtsContent: readFileSync(compiledDts, 'utf8'),
      createDefaultLocalAutomationConfig: loaded.createDefaultLocalAutomationConfig,
      createDefaultBluetoothConfig: loaded.createDefaultBluetoothConfig,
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

export function writePcAppSharedLocalAutomationJson({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-local-automation.json'),
  cjsOutFile = path.join(path.dirname(outFile), 'shared-local-automation.cjs'),
  dtsOutFile = path.resolve(path.dirname(outFile), '..', 'shared-types', 'local-automation.d.ts'),
  sharedSourcePath,
}: {
  outFile?: string;
  cjsOutFile?: string;
  dtsOutFile?: string;
  sharedSourcePath?: string;
} = {}): SharedLocalAutomationValues {
  const { values, cjsContent, dtsContent } = compileSharedLocalAutomationFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(values, null, 2)}\n`, 'utf8');
  mkdirSync(path.dirname(cjsOutFile), { recursive: true });
  writeFileSync(cjsOutFile, cjsContent, 'utf8');
  mkdirSync(path.dirname(dtsOutFile), { recursive: true });
  writeFileSync(dtsOutFile, dtsContent, 'utf8');
  return values;
}

function resolveLoadedSharedLocalAutomation(): {
  values: SharedLocalAutomationValues;
  createDefaultLocalAutomationConfig: () => LocalAutomationConfig;
  createDefaultBluetoothConfig: () => LocalAutomationBluetoothConfig;
} {
  if (cachedValues && cachedCreateDefaultConfig && cachedCreateDefaultBluetoothConfig) {
    return {
      values: cachedValues,
      createDefaultLocalAutomationConfig: cachedCreateDefaultConfig,
      createDefaultBluetoothConfig: cachedCreateDefaultBluetoothConfig,
    };
  }
  const sourcePath = resolveSharedSourcePath();
  const artifactsExist = existsSync(DEFAULT_SHARED_LOCAL_AUTOMATION_JSON_PATH)
    && existsSync(DEFAULT_SHARED_LOCAL_AUTOMATION_CJS_PATH);
  const artifactsFresh = artifactsExist && (
    !sourcePath
    || (
      statSync(DEFAULT_SHARED_LOCAL_AUTOMATION_JSON_PATH).mtimeMs >= statSync(sourcePath).mtimeMs
      && statSync(DEFAULT_SHARED_LOCAL_AUTOMATION_CJS_PATH).mtimeMs >= statSync(sourcePath).mtimeMs
    )
  );
  if (artifactsFresh) {
    const values = parseSharedPayload(
      JSON.parse(readFileSync(DEFAULT_SHARED_LOCAL_AUTOMATION_JSON_PATH, 'utf8')) as RawSharedLocalAutomationModule,
      DEFAULT_SHARED_LOCAL_AUTOMATION_JSON_PATH,
    );
    const loadedCjs = createRequire(import.meta.url)(DEFAULT_SHARED_LOCAL_AUTOMATION_CJS_PATH) as RawSharedLocalAutomationModule;
    if (
      typeof loadedCjs.createDefaultLocalAutomationConfig === 'function'
      && typeof loadedCjs.createDefaultBluetoothConfig === 'function'
    ) {
      cachedValues = values;
      cachedCreateDefaultConfig = loadedCjs.createDefaultLocalAutomationConfig;
      cachedCreateDefaultBluetoothConfig = loadedCjs.createDefaultBluetoothConfig;
      return {
        values,
        createDefaultLocalAutomationConfig: cachedCreateDefaultConfig,
        createDefaultBluetoothConfig: cachedCreateDefaultBluetoothConfig,
      };
    }
  }
  const compiled = compileSharedLocalAutomationFromSharedTs();
  cachedValues = compiled.values;
  cachedCreateDefaultConfig = compiled.createDefaultLocalAutomationConfig;
  cachedCreateDefaultBluetoothConfig = compiled.createDefaultBluetoothConfig;
  return {
    values: compiled.values,
    createDefaultLocalAutomationConfig: cachedCreateDefaultConfig,
    createDefaultBluetoothConfig: cachedCreateDefaultBluetoothConfig,
  };
}

const LOADED_SHARED_LOCAL_AUTOMATION = resolveLoadedSharedLocalAutomation();
export const PC_APP_LOCAL_AUTOMATION_CHANNELS = LOADED_SHARED_LOCAL_AUTOMATION.values.PC_APP_LOCAL_AUTOMATION_CHANNELS;
export const LOCAL_AUTOMATION_OPEN_EVENT = LOADED_SHARED_LOCAL_AUTOMATION.values.LOCAL_AUTOMATION_OPEN_EVENT;
export const LOCAL_AUTOMATION_OPEN_PENDING_KEY = LOADED_SHARED_LOCAL_AUTOMATION.values.LOCAL_AUTOMATION_OPEN_PENDING_KEY;
export const LOCAL_AUTOMATION_DEFAULTS = LOADED_SHARED_LOCAL_AUTOMATION.values.LOCAL_AUTOMATION_DEFAULTS;
export const createDefaultLocalAutomationConfig = LOADED_SHARED_LOCAL_AUTOMATION.createDefaultLocalAutomationConfig;
export const createDefaultBluetoothConfig = LOADED_SHARED_LOCAL_AUTOMATION.createDefaultBluetoothConfig;
