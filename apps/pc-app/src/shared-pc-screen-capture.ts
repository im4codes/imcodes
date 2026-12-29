import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  PC_APP_SCREEN_CAPTURE_CHANNELS as SharedScreenCaptureChannelsMap,
  PC_SCREEN_CAPTURE_LIMITS as SharedScreenCaptureLimitsMap,
  PcCaptureCapabilitiesQuery,
  PcCaptureDeliveryAck,
  PcCaptureDeliveryKind,
  PcCaptureDeliveryMode,
  PcCaptureDeliveryProgress,
  PcCaptureDeliveryRequest,
  PcCaptureOcrEngine,
  PcCaptureOcrHit,
  PcCaptureOcrResult,
  PcCapturePermissionStatus,
  PcCaptureReadDeliveryFileRequest,
  PcCaptureReadDeliveryFileResult,
  PcCaptureTargetScope,
  PcCaptureTargetSession,
  PcCaptureTranslateCapabilities,
  PcCaptureTranslateEngine,
  PcCaptureTranslateResult,
  PcScreenCaptureCommandResult,
  PcScreenCaptureConfig,
  PcScreenCaptureState,
} from '../dist/shared-types/pc-screen-capture.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_SCREEN_CAPTURE_JSON_PATH = path.join(THIS_DIR, 'shared-pc-screen-capture.json');
export const DEFAULT_SHARED_SCREEN_CAPTURE_CJS_PATH = path.join(THIS_DIR, 'shared-pc-screen-capture.cjs');
export const DEFAULT_SHARED_SCREEN_CAPTURE_DTS_PATH = path.resolve(
  THIS_DIR,
  '..',
  'dist',
  'shared-types',
  'pc-screen-capture.d.ts',
);

export type {
  PcCaptureCapabilitiesQuery,
  PcCaptureDeliveryAck,
  PcCaptureDeliveryKind,
  PcCaptureDeliveryMode,
  PcCaptureDeliveryProgress,
  PcCaptureDeliveryRequest,
  PcCaptureOcrEngine,
  PcCaptureOcrHit,
  PcCaptureOcrResult,
  PcCapturePermissionStatus,
  PcCaptureReadDeliveryFileRequest,
  PcCaptureReadDeliveryFileResult,
  PcCaptureTargetScope,
  PcCaptureTargetSession,
  PcCaptureTranslateCapabilities,
  PcCaptureTranslateEngine,
  PcCaptureTranslateResult,
  PcScreenCaptureCommandResult,
  PcScreenCaptureConfig,
  PcScreenCaptureState,
};

export type ScreenCaptureChannelsMap = typeof SharedScreenCaptureChannelsMap;
export type ScreenCaptureLimitsMap = typeof SharedScreenCaptureLimitsMap;

export interface SharedScreenCaptureValues {
  PC_APP_SCREEN_CAPTURE_CHANNELS: ScreenCaptureChannelsMap;
  DEFAULT_SCREENSHOT_SHORTCUT: string;
  DEFAULT_RECORD_SHORTCUT: string;
  DEFAULT_TRANSLATE_TARGET_LANG: string;
  DEFAULT_OLLAMA_LOOPBACK_ENDPOINT: string;
  DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT: string;
  PC_SCREEN_CAPTURE_LIMITS: ScreenCaptureLimitsMap;
}

interface RawSharedScreenCaptureModule {
  PC_APP_SCREEN_CAPTURE_CHANNELS?: Record<string, unknown>;
  DEFAULT_SCREENSHOT_SHORTCUT?: unknown;
  DEFAULT_RECORD_SHORTCUT?: unknown;
  DEFAULT_TRANSLATE_TARGET_LANG?: unknown;
  DEFAULT_OLLAMA_LOOPBACK_ENDPOINT?: unknown;
  DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT?: unknown;
  PC_SCREEN_CAPTURE_LIMITS?: Record<string, unknown>;
  createDefaultPcScreenCaptureConfig?: () => PcScreenCaptureConfig;
  validateLoopbackHttpUrl?: (raw: string) => string | null;
  validateShortcutAccelerator?: (raw: unknown) => string | null;
  normalizePcScreenCaptureConfig?: (
    raw: unknown,
    fallback?: PcScreenCaptureConfig,
  ) => { ok: true; config: PcScreenCaptureConfig } | { ok: false; error: string };
  sanitizeTargetSessions?: (raw: unknown) => PcCaptureTargetSession[];
  getCaptureTargetKey?: (target: PcCaptureTargetSession) => string;
  isLoopbackIpAddress?: (rawIp: string) => boolean;
}

interface CompiledSharedScreenCaptureResult {
  values: SharedScreenCaptureValues;
  cjsContent: string;
  dtsContent: string;
  createDefaultPcScreenCaptureConfig: () => PcScreenCaptureConfig;
  validateLoopbackHttpUrl: (raw: string) => string | null;
  validateShortcutAccelerator: (raw: unknown) => string | null;
  normalizePcScreenCaptureConfig: (
    raw: unknown,
    fallback?: PcScreenCaptureConfig,
  ) => { ok: true; config: PcScreenCaptureConfig } | { ok: false; error: string };
  sanitizeTargetSessions: (raw: unknown) => PcCaptureTargetSession[];
  getCaptureTargetKey: (target: PcCaptureTargetSession) => string;
  isLoopbackIpAddress: (rawIp: string) => boolean;
}

let cachedResult: Omit<CompiledSharedScreenCaptureResult, 'cjsContent' | 'dtsContent'> | null = null;
const compiledSourceCache = new Map<
  string,
  { mtimeMs: number; size: number; result: CompiledSharedScreenCaptureResult }
>();

function resolveSharedSourcePath(explicitPath?: string): string | null {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : null;
  }
  const candidates = [
    path.resolve(THIS_DIR, '..', '..', '..', 'shared', 'pc-screen-capture.ts'),
    path.resolve(THIS_DIR, '..', '..', '..', '..', 'shared', 'pc-screen-capture.ts'),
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
  payload: RawSharedScreenCaptureModule | null | undefined,
  sourceLabel: string,
): SharedScreenCaptureValues {
  const reqStr = (v: unknown, name: string): string => {
    if (typeof v !== 'string' || !v.trim()) {
      throw new Error(`Invalid ${name} in ${sourceLabel}`);
    }
    return v.trim();
  };
  if (!payload?.PC_SCREEN_CAPTURE_LIMITS || typeof payload.PC_SCREEN_CAPTURE_LIMITS !== 'object') {
    throw new Error(`Invalid PC_SCREEN_CAPTURE_LIMITS in ${sourceLabel}`);
  }
  return {
    PC_APP_SCREEN_CAPTURE_CHANNELS: freezeValidatedStringMap(
      payload.PC_APP_SCREEN_CAPTURE_CHANNELS,
      'PC_APP_SCREEN_CAPTURE_CHANNELS',
      sourceLabel,
    ) as unknown as ScreenCaptureChannelsMap,
    DEFAULT_SCREENSHOT_SHORTCUT: reqStr(payload.DEFAULT_SCREENSHOT_SHORTCUT, 'DEFAULT_SCREENSHOT_SHORTCUT'),
    DEFAULT_RECORD_SHORTCUT: reqStr(payload.DEFAULT_RECORD_SHORTCUT, 'DEFAULT_RECORD_SHORTCUT'),
    DEFAULT_TRANSLATE_TARGET_LANG: reqStr(payload.DEFAULT_TRANSLATE_TARGET_LANG, 'DEFAULT_TRANSLATE_TARGET_LANG'),
    DEFAULT_OLLAMA_LOOPBACK_ENDPOINT: reqStr(payload.DEFAULT_OLLAMA_LOOPBACK_ENDPOINT, 'DEFAULT_OLLAMA_LOOPBACK_ENDPOINT'),
    DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT: reqStr(payload.DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT, 'DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT'),
    PC_SCREEN_CAPTURE_LIMITS: Object.freeze({ ...payload.PC_SCREEN_CAPTURE_LIMITS }) as unknown as ScreenCaptureLimitsMap,
  };
}

function compileSharedScreenCaptureFromSharedTs(sharedSourcePath?: string): CompiledSharedScreenCaptureResult {
  const sourcePath = resolveSharedSourcePath(sharedSourcePath);
  if (!sourcePath) {
    throw new Error('Unable to locate shared/pc-screen-capture.ts');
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
  const tempDir = mkdtempSync(path.join(tmpdir(), 'imcodes-screen-capture-shared-'));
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
    const loaded = createRequire(path.join(tempDir, 'package.json'))(`./${path.basename(compiledEntry)}`) as RawSharedScreenCaptureModule;
    if (
      typeof loaded.createDefaultPcScreenCaptureConfig !== 'function'
      || typeof loaded.validateLoopbackHttpUrl !== 'function'
      || typeof loaded.validateShortcutAccelerator !== 'function'
      || typeof loaded.normalizePcScreenCaptureConfig !== 'function'
      || typeof loaded.sanitizeTargetSessions !== 'function'
      || typeof loaded.getCaptureTargetKey !== 'function'
      || typeof loaded.isLoopbackIpAddress !== 'function'
    ) {
      throw new Error(`Missing helper functions in ${sourcePath}`);
    }
    const result: CompiledSharedScreenCaptureResult = {
      values: parseSharedPayload(loaded, sourcePath),
      cjsContent,
      dtsContent: readFileSync(compiledDts, 'utf8'),
      createDefaultPcScreenCaptureConfig: loaded.createDefaultPcScreenCaptureConfig,
      validateLoopbackHttpUrl: loaded.validateLoopbackHttpUrl,
      validateShortcutAccelerator: loaded.validateShortcutAccelerator,
      normalizePcScreenCaptureConfig: loaded.normalizePcScreenCaptureConfig,
      sanitizeTargetSessions: loaded.sanitizeTargetSessions,
      getCaptureTargetKey: loaded.getCaptureTargetKey,
      isLoopbackIpAddress: loaded.isLoopbackIpAddress,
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

export function writePcAppSharedScreenCaptureJson({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-pc-screen-capture.json'),
  cjsOutFile = path.join(path.dirname(outFile), 'shared-pc-screen-capture.cjs'),
  dtsOutFile = path.resolve(path.dirname(outFile), '..', 'shared-types', 'pc-screen-capture.d.ts'),
  sharedSourcePath,
}: {
  outFile?: string;
  cjsOutFile?: string;
  dtsOutFile?: string;
  sharedSourcePath?: string;
} = {}): SharedScreenCaptureValues {
  const { values, cjsContent, dtsContent } = compileSharedScreenCaptureFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(values, null, 2)}\n`, 'utf8');
  mkdirSync(path.dirname(cjsOutFile), { recursive: true });
  writeFileSync(cjsOutFile, cjsContent, 'utf8');
  mkdirSync(path.dirname(dtsOutFile), { recursive: true });
  writeFileSync(dtsOutFile, dtsContent, 'utf8');
  return values;
}

function resolveLoaded(): Omit<CompiledSharedScreenCaptureResult, 'cjsContent' | 'dtsContent'> {
  if (cachedResult) return cachedResult;
  const sourcePath = resolveSharedSourcePath();
  const artifactsExist = existsSync(DEFAULT_SHARED_SCREEN_CAPTURE_JSON_PATH)
    && existsSync(DEFAULT_SHARED_SCREEN_CAPTURE_CJS_PATH);
  const artifactsFresh = artifactsExist && (
    !sourcePath
    || (
      statSync(DEFAULT_SHARED_SCREEN_CAPTURE_JSON_PATH).mtimeMs >= statSync(sourcePath).mtimeMs
      && statSync(DEFAULT_SHARED_SCREEN_CAPTURE_CJS_PATH).mtimeMs >= statSync(sourcePath).mtimeMs
    )
  );
  if (artifactsFresh) {
    const values = parseSharedPayload(
      JSON.parse(readFileSync(DEFAULT_SHARED_SCREEN_CAPTURE_JSON_PATH, 'utf8')) as RawSharedScreenCaptureModule,
      DEFAULT_SHARED_SCREEN_CAPTURE_JSON_PATH,
    );
    const loadedCjs = createRequire(import.meta.url)(DEFAULT_SHARED_SCREEN_CAPTURE_CJS_PATH) as RawSharedScreenCaptureModule;
    if (
      typeof loadedCjs.createDefaultPcScreenCaptureConfig === 'function'
      && typeof loadedCjs.validateLoopbackHttpUrl === 'function'
      && typeof loadedCjs.validateShortcutAccelerator === 'function'
      && typeof loadedCjs.normalizePcScreenCaptureConfig === 'function'
      && typeof loadedCjs.sanitizeTargetSessions === 'function'
      && typeof loadedCjs.getCaptureTargetKey === 'function'
      && typeof loadedCjs.isLoopbackIpAddress === 'function'
    ) {
      cachedResult = {
        values,
        createDefaultPcScreenCaptureConfig: loadedCjs.createDefaultPcScreenCaptureConfig,
        validateLoopbackHttpUrl: loadedCjs.validateLoopbackHttpUrl,
        validateShortcutAccelerator: loadedCjs.validateShortcutAccelerator,
        normalizePcScreenCaptureConfig: loadedCjs.normalizePcScreenCaptureConfig,
        sanitizeTargetSessions: loadedCjs.sanitizeTargetSessions,
        getCaptureTargetKey: loadedCjs.getCaptureTargetKey,
        isLoopbackIpAddress: loadedCjs.isLoopbackIpAddress,
      };
      return cachedResult;
    }
  }
  const compiled = compileSharedScreenCaptureFromSharedTs();
  cachedResult = {
    values: compiled.values,
    createDefaultPcScreenCaptureConfig: compiled.createDefaultPcScreenCaptureConfig,
    validateLoopbackHttpUrl: compiled.validateLoopbackHttpUrl,
    validateShortcutAccelerator: compiled.validateShortcutAccelerator,
    normalizePcScreenCaptureConfig: compiled.normalizePcScreenCaptureConfig,
    sanitizeTargetSessions: compiled.sanitizeTargetSessions,
    getCaptureTargetKey: compiled.getCaptureTargetKey,
    isLoopbackIpAddress: compiled.isLoopbackIpAddress,
  };
  return cachedResult;
}

const LOADED = resolveLoaded();
export const PC_APP_SCREEN_CAPTURE_CHANNELS = LOADED.values.PC_APP_SCREEN_CAPTURE_CHANNELS;
export const DEFAULT_SCREENSHOT_SHORTCUT = LOADED.values.DEFAULT_SCREENSHOT_SHORTCUT;
export const DEFAULT_RECORD_SHORTCUT = LOADED.values.DEFAULT_RECORD_SHORTCUT;
export const DEFAULT_TRANSLATE_TARGET_LANG = LOADED.values.DEFAULT_TRANSLATE_TARGET_LANG;
export const DEFAULT_OLLAMA_LOOPBACK_ENDPOINT = LOADED.values.DEFAULT_OLLAMA_LOOPBACK_ENDPOINT;
export const DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT = LOADED.values.DEFAULT_LM_STUDIO_LOOPBACK_ENDPOINT;
export const PC_SCREEN_CAPTURE_LIMITS = LOADED.values.PC_SCREEN_CAPTURE_LIMITS;
export const createDefaultPcScreenCaptureConfig = LOADED.createDefaultPcScreenCaptureConfig;
export const validateLoopbackHttpUrl = LOADED.validateLoopbackHttpUrl;
export const validateShortcutAccelerator = LOADED.validateShortcutAccelerator;
export const normalizePcScreenCaptureConfig = LOADED.normalizePcScreenCaptureConfig;
export const sanitizeTargetSessions = LOADED.sanitizeTargetSessions;
export const getCaptureTargetKey = LOADED.getCaptureTargetKey;
export const isLoopbackIpAddress = LOADED.isLoopbackIpAddress;
