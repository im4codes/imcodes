import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SHARED_PC_APP_UPDATER_JSON_PATH = path.join(THIS_DIR, 'shared-pc-app-updater.json');

export type PcAppAutoUpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'up_to_date'
  | 'error'
  | 'unavailable';

export interface PcAppAutoUpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface PcAppAutoUpdateStatus {
  enabled: boolean;
  currentVersion: string;
  state: PcAppAutoUpdateState;
  availableVersion: string | null;
  downloadedVersion: string | null;
  progress: PcAppAutoUpdateProgress | null;
  error: string | null;
  manualRequestSeq?: number;
}

export interface SharedPcAppUpdaterValues {
  PC_APP_AUTO_UPDATE_STATE: Readonly<{
    IDLE: 'idle';
    CHECKING: 'checking';
    AVAILABLE: 'available';
    DOWNLOADING: 'downloading';
    DOWNLOADED: 'downloaded';
    INSTALLING: 'installing';
    UP_TO_DATE: 'up_to_date';
    ERROR: 'error';
    UNAVAILABLE: 'unavailable';
  }>;
  PC_APP_UPDATER_CHANNELS: Readonly<{
    getStatus: string;
    check: string;
    download: string;
    quitAndInstall: string;
    event: string;
  }>;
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

let cachedValues: SharedPcAppUpdaterValues | null = null;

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

function assertString(value: unknown, field: string, sourceLabel: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Invalid ${field} value in ${sourceLabel}`);
  }
  return value;
}

function assertFiniteNumber(value: unknown, field: string, sourceLabel: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid ${field} value in ${sourceLabel}`);
  }
  return value;
}

function parseSharedPayload(
  payload: RawSharedPcAppUpdaterPayload | null | undefined,
  sourceLabel: string,
): SharedPcAppUpdaterValues {
  const s = payload?.PC_APP_AUTO_UPDATE_STATE ?? {};
  const ch = payload?.PC_APP_UPDATER_CHANNELS ?? {};
  return {
    PC_APP_AUTO_UPDATE_STATE: Object.freeze({
      IDLE: assertString(s.IDLE, 'PC_APP_AUTO_UPDATE_STATE.IDLE', sourceLabel) as 'idle',
      CHECKING: assertString(s.CHECKING, 'PC_APP_AUTO_UPDATE_STATE.CHECKING', sourceLabel) as 'checking',
      AVAILABLE: assertString(s.AVAILABLE, 'PC_APP_AUTO_UPDATE_STATE.AVAILABLE', sourceLabel) as 'available',
      DOWNLOADING: assertString(s.DOWNLOADING, 'PC_APP_AUTO_UPDATE_STATE.DOWNLOADING', sourceLabel) as 'downloading',
      DOWNLOADED: assertString(s.DOWNLOADED, 'PC_APP_AUTO_UPDATE_STATE.DOWNLOADED', sourceLabel) as 'downloaded',
      INSTALLING: assertString(s.INSTALLING, 'PC_APP_AUTO_UPDATE_STATE.INSTALLING', sourceLabel) as 'installing',
      UP_TO_DATE: assertString(s.UP_TO_DATE, 'PC_APP_AUTO_UPDATE_STATE.UP_TO_DATE', sourceLabel) as 'up_to_date',
      ERROR: assertString(s.ERROR, 'PC_APP_AUTO_UPDATE_STATE.ERROR', sourceLabel) as 'error',
      UNAVAILABLE: assertString(s.UNAVAILABLE, 'PC_APP_AUTO_UPDATE_STATE.UNAVAILABLE', sourceLabel) as 'unavailable',
    }),
    PC_APP_UPDATER_CHANNELS: Object.freeze({
      getStatus: assertString(ch.getStatus, 'PC_APP_UPDATER_CHANNELS.getStatus', sourceLabel),
      check: assertString(ch.check, 'PC_APP_UPDATER_CHANNELS.check', sourceLabel),
      download: assertString(ch.download, 'PC_APP_UPDATER_CHANNELS.download', sourceLabel),
      quitAndInstall: assertString(ch.quitAndInstall, 'PC_APP_UPDATER_CHANNELS.quitAndInstall', sourceLabel),
      event: assertString(ch.event, 'PC_APP_UPDATER_CHANNELS.event', sourceLabel),
    }),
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

/**
 * Compile and load shared updater constants directly from `shared/pc-app-updater.ts`
 * so `apps/pc-app` keeps `shared/pc-app-updater.ts` as its single source of truth.
 */
export function loadSharedPcAppUpdaterFromSharedTs(sharedSourcePath?: string): SharedPcAppUpdaterValues {
  const sourcePath = resolveSharedSourcePath(sharedSourcePath);
  if (!sourcePath) {
    throw new Error('Unable to locate shared/pc-app-updater.ts');
  }
  const req = createRequire(import.meta.url);
  const ts = req('typescript') as typeof import('typescript');
  const sharedDir = path.dirname(sourcePath);
  const tempDir = mkdtempSync(path.join(tmpdir(), 'imcodes-pc-app-updater-shared-'));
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
    writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({ type: 'commonjs' }), 'utf8');
    const loaded = createRequire(path.join(tempDir, 'package.json'))(`./${path.basename(compiledEntry)}`) as RawSharedPcAppUpdaterPayload;
    return parseSharedPayload(loaded, sourcePath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function writePcAppSharedUpdaterJson({
  outFile = path.resolve(THIS_DIR, '..', 'dist', 'src', 'shared-pc-app-updater.json'),
  sharedSourcePath,
}: {
  outFile?: string;
  sharedSourcePath?: string;
} = {}): SharedPcAppUpdaterValues {
  const payload = loadSharedPcAppUpdaterFromSharedTs(sharedSourcePath);
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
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
  const resolved = existsSync(jsonPath)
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
