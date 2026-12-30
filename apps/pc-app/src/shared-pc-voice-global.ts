import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileSharedTsToStandaloneCjs } from './shared-cjs-bundle.ts';
import type {
  GLOBAL_VOICE_IPC_CHANNELS as SharedGlobalVoiceIpcChannelsMap,
  GlobalVoiceDictationAck,
  GlobalVoiceDictationCommand,
  GlobalVoiceDictationEvent,
  GlobalVoiceDictationEventEnvelope,
  GlobalVoiceEnginePreference,
} from '../dist/shared-types/pc-voice-global.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_PC_VOICE_GLOBAL_JSON_PATH = path.join(THIS_DIR, 'shared-pc-voice-global.json');
export const DEFAULT_SHARED_PC_VOICE_GLOBAL_CJS_PATH = path.join(THIS_DIR, 'shared-pc-voice-global.cjs');
export const DEFAULT_SHARED_PC_VOICE_GLOBAL_DTS_PATH = path.resolve(
  THIS_DIR,
  '..',
  'dist',
  'shared-types',
  'pc-voice-global.d.ts',
);

export type {
  GlobalVoiceDictationAck,
  GlobalVoiceDictationCommand,
  GlobalVoiceDictationEvent,
  GlobalVoiceDictationEventEnvelope,
  GlobalVoiceEnginePreference,
};
export type GlobalVoiceIpcChannelsMap = typeof SharedGlobalVoiceIpcChannelsMap;

export interface SharedPcVoiceGlobalValues {
  GLOBAL_VOICE_IPC_CHANNELS: GlobalVoiceIpcChannelsMap;
}

interface RawSharedPcVoiceGlobalModule {
  GLOBAL_VOICE_IPC_CHANNELS?: Record<string, unknown>;
  normalizeGlobalVoiceEnginePreference?: (raw: unknown) => GlobalVoiceEnginePreference;
}

interface CompiledSharedPcVoiceGlobalResult {
  values: SharedPcVoiceGlobalValues;
  cjsContent: string;
  dtsContent: string;
  normalizeGlobalVoiceEnginePreference: (raw: unknown) => GlobalVoiceEnginePreference;
}

let cachedValues: SharedPcVoiceGlobalValues | null = null;
let cachedNormalizer: ((raw: unknown) => GlobalVoiceEnginePreference) | null = null;

function resolveSharedSourcePath(explicitPath?: string): string | null {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : null;
  }
  const candidates = [
    path.resolve(THIS_DIR, '..', '..', '..', 'shared', 'pc-voice-global.ts'),
    path.resolve(THIS_DIR, '..', '..', '..', '..', 'shared', 'pc-voice-global.ts'),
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
  payload: { GLOBAL_VOICE_IPC_CHANNELS?: Record<string, unknown> } | null | undefined,
  sourceLabel: string,
): SharedPcVoiceGlobalValues {
  return {
    GLOBAL_VOICE_IPC_CHANNELS: freezeValidatedStringMap(
      payload?.GLOBAL_VOICE_IPC_CHANNELS,
      'GLOBAL_VOICE_IPC_CHANNELS',
      sourceLabel,
    ) as unknown as GlobalVoiceIpcChannelsMap,
  };
}

function compileSharedPcVoiceGlobalFromSharedTs(sharedSourcePath?: string): CompiledSharedPcVoiceGlobalResult {
  const sourcePath = resolveSharedSourcePath(sharedSourcePath);
  if (!sourcePath) {
    throw new Error('Unable to locate shared/pc-voice-global.ts');
  }
  const bundled = compileSharedTsToStandaloneCjs<RawSharedPcVoiceGlobalModule>({
    sourcePath,
    emitDts: true,
    tempPrefix: 'imcodes-pc-voice-global-shared-',
  });
  if (typeof bundled.loaded.normalizeGlobalVoiceEnginePreference !== 'function') {
    throw new Error(`Missing normalizeGlobalVoiceEnginePreference in ${sourcePath}`);
  }
  return {
    values: parseSharedPayload(bundled.loaded, sourcePath),
    cjsContent: bundled.cjsContent,
    dtsContent: bundled.dtsContent!,
    normalizeGlobalVoiceEnginePreference: bundled.loaded.normalizeGlobalVoiceEnginePreference,
  };
}

export function loadSharedPcVoiceGlobalFromSharedTs(sharedSourcePath?: string): SharedPcVoiceGlobalValues {
  return compileSharedPcVoiceGlobalFromSharedTs(sharedSourcePath).values;
}

export function writePcAppSharedGlobalVoiceJson({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-pc-voice-global.json'),
  cjsOutFile = path.join(path.dirname(outFile), 'shared-pc-voice-global.cjs'),
  dtsOutFile = path.resolve(path.dirname(outFile), '..', 'shared-types', 'pc-voice-global.d.ts'),
  sharedSourcePath,
}: {
  outFile?: string;
  cjsOutFile?: string;
  dtsOutFile?: string;
  sharedSourcePath?: string;
} = {}): SharedPcVoiceGlobalValues {
  const { values, cjsContent, dtsContent } = compileSharedPcVoiceGlobalFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(values, null, 2)}\n`, 'utf8');
  mkdirSync(path.dirname(cjsOutFile), { recursive: true });
  writeFileSync(cjsOutFile, cjsContent, 'utf8');
  mkdirSync(path.dirname(dtsOutFile), { recursive: true });
  writeFileSync(dtsOutFile, dtsContent, 'utf8');
  return values;
}

function resolveLoadedSharedPcVoiceGlobal(): {
  values: SharedPcVoiceGlobalValues;
  normalizeGlobalVoiceEnginePreference: (raw: unknown) => GlobalVoiceEnginePreference;
} {
  if (cachedValues && cachedNormalizer) {
    return {
      values: cachedValues,
      normalizeGlobalVoiceEnginePreference: cachedNormalizer,
    };
  }
  const sourcePath = resolveSharedSourcePath();
  const artifactsExist = existsSync(DEFAULT_SHARED_PC_VOICE_GLOBAL_JSON_PATH)
    && existsSync(DEFAULT_SHARED_PC_VOICE_GLOBAL_CJS_PATH);
  const artifactsFresh = artifactsExist && (
    !sourcePath
    || (
      statSync(DEFAULT_SHARED_PC_VOICE_GLOBAL_JSON_PATH).mtimeMs >= statSync(sourcePath).mtimeMs
      && statSync(DEFAULT_SHARED_PC_VOICE_GLOBAL_CJS_PATH).mtimeMs >= statSync(sourcePath).mtimeMs
    )
  );
  if (artifactsFresh) {
    const values = parseSharedPayload(
      JSON.parse(readFileSync(DEFAULT_SHARED_PC_VOICE_GLOBAL_JSON_PATH, 'utf8')) as {
        GLOBAL_VOICE_IPC_CHANNELS?: Record<string, unknown>;
      },
      DEFAULT_SHARED_PC_VOICE_GLOBAL_JSON_PATH,
    );
    const loadedCjs = createRequire(import.meta.url)(DEFAULT_SHARED_PC_VOICE_GLOBAL_CJS_PATH) as RawSharedPcVoiceGlobalModule;
    if (typeof loadedCjs.normalizeGlobalVoiceEnginePreference === 'function') {
      cachedValues = values;
      cachedNormalizer = loadedCjs.normalizeGlobalVoiceEnginePreference;
      return { values, normalizeGlobalVoiceEnginePreference: cachedNormalizer };
    }
  }
  const compiled = compileSharedPcVoiceGlobalFromSharedTs();
  cachedValues = compiled.values;
  cachedNormalizer = compiled.normalizeGlobalVoiceEnginePreference;
  return {
    values: compiled.values,
    normalizeGlobalVoiceEnginePreference: compiled.normalizeGlobalVoiceEnginePreference,
  };
}

const LOADED_SHARED_PC_VOICE_GLOBAL = resolveLoadedSharedPcVoiceGlobal();
export const GLOBAL_VOICE_IPC_CHANNELS = LOADED_SHARED_PC_VOICE_GLOBAL.values.GLOBAL_VOICE_IPC_CHANNELS;
export const normalizeGlobalVoiceEnginePreference = LOADED_SHARED_PC_VOICE_GLOBAL.normalizeGlobalVoiceEnginePreference;
