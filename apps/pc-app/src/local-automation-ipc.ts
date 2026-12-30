import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import {
  PC_APP_LOCAL_AUTOMATION_CHANNELS,
  createDefaultLocalAutomationConfig,
  type ConnectedPhoneDeviceInfo,
  type LocalAutomationAction,
  type LocalAutomationActionResult,
  type LocalAutomationCommandResult,
  type LocalAutomationConfig,
  type LocalAutomationNotifySessionEvent,
  type LocalAutomationPhoneKeywordRule,
  type LocalAutomationProximityErrorCode,
  type LocalAutomationProximityPairQrResult,
  type LocalAutomationProximityStatus,
  type LocalAutomationRuleStatus,
  type LocalAutomationState,
  type LocalAutomationUnavailableReason,
  type LocalAutomationUnlockBlockReason,
  type LocalProximityUnlockReadiness,
  type PairedBluetoothDeviceInfo,
} from './shared-local-automation.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export { PC_APP_LOCAL_AUTOMATION_CHANNELS };

const DEFAULT_LOCAL_PANEL_BASE_URL = 'http://127.0.0.1:43751';
const LOCAL_PANEL_COOKIE_NAME = 'aidesk-local-session';
const LOCAL_PANEL_CSRF_HEADER = 'x-aidesk-csrf';
const LOCAL_PANEL_TIMEOUT_MS = 5_000;
const GRANT_ELEVATION_TIMEOUT_MS = 120_000;
const RPC_TIMEOUT_MS = 15_000;
const UNLOCK_TOKEN_ENV_NAME = 'IMCODES_PROXIMITY_UNLOCK_TOKEN';
const PROOF_SECRET_ENV_NAME = 'IMCODES_PROXIMITY_PROOF_SECRET';
const CONFIG_FILE_NAME = 'local-automation.json';
const TOKEN_ENCRYPTED_FILE_NAME = '.proximity-unlock-token.bin';
const TOKEN_FALLBACK_FILE_NAME = '.proximity-unlock-token.raw';
const PROOF_SECRET_ENCRYPTED_FILE_NAME = '.proximity-proof-secret.bin';
const PROOF_SECRET_FALLBACK_FILE_NAME = '.proximity-proof-secret.raw';
const PROOF_PC_ID_FILE_NAME = '.proximity-pc-id';
const PROOF_SECRET_BYTE_LEN = 32;
const PROXIMITY_PAIR_URI_SCHEME = 'imcodes://proximity-pair';
const RESTART_BACKOFF_MS = [1_000, 2_000, 5_000, 15_000] as const;
const MAX_CONSECUTIVE_CRASHES = 5;
const OSASCRIPT = '/usr/bin/osascript';
const PKEXEC = '/usr/bin/pkexec';

export interface SafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

export interface LocalAutomationChildProcessLike {
  stdin: { write: (data: string) => boolean | void; end?: () => void } | null;
  stdout: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
  killed?: boolean;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  on: (event: string, listener: (...args: any[]) => void) => unknown;
  removeAllListeners?: () => unknown;
}

export type LocalAutomationSpawnFn = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: ['pipe', 'pipe', 'pipe'] },
) => LocalAutomationChildProcessLike;

export type LocalAutomationGrantRunner = (
  edgeBin: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ ok: true; stdout: string } | { ok: false; error: LocalAutomationProximityErrorCode }>;

export interface PcAppLocalAutomationControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  userDataDir: string;
  sendToRenderer?: (channel: string, payload: unknown) => void;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string | null;
  helperBinaryPath?: string | null;
  ocrBinaryPath?: string | null;
  edgeBinaryPath?: string | null;
  edgeStateDir?: string | null;
  localPanelBaseUrl?: string;
  fetchImpl?: typeof fetch;
  spawnImpl?: LocalAutomationSpawnFn;
  safeStorage?: SafeStorageLike | null;
  runElevatedGrant?: LocalAutomationGrantRunner;
  openExternalUrl?: (url: string) => Promise<void> | void;
  isRoot?: () => boolean;
  autoStart?: boolean;
  now?: () => number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface PcAppLocalAutomationController {
  start: () => void;
  stop: () => void;
  getState: () => Promise<LocalAutomationState>;
  updateConfig: (config: LocalAutomationConfig) => Promise<LocalAutomationCommandResult>;
  upsertRule: (rule: LocalAutomationPhoneKeywordRule) => Promise<LocalAutomationCommandResult>;
  deleteRule: (ruleId: string) => Promise<LocalAutomationCommandResult>;
  refreshDevices: () => Promise<LocalAutomationCommandResult>;
  setProximityUnlockEnabled: (enabled: boolean) => Promise<LocalAutomationCommandResult>;
  getProximityPairQr: () => Promise<LocalAutomationProximityPairQrResult>;
  clearProximityPairSecret: () => Promise<LocalAutomationCommandResult>;
  openBluetoothSettings: () => Promise<{ ok: boolean; error?: string }>;
  testAction: (actions: LocalAutomationAction[]) => Promise<LocalAutomationCommandResult>;
  notifyPcLockState: (locked: boolean) => void;
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
}

interface PendingRpc {
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: RpcIncomingEvent) => void;
  reject: (err: Error) => void;
}

interface RpcIncomingEvent {
  event?: string;
  id?: string | null;
  ok?: boolean;
  error?: string | null;
  config?: LocalAutomationConfig;
  pcLocked?: boolean;
  bluetoothDevices?: PairedBluetoothDeviceInfo[];
  phoneDevices?: ConnectedPhoneDeviceInfo[];
  ruleStatuses?: LocalAutomationRuleStatus[];
  status?: LocalAutomationRuleStatus | LocalAutomationProximityStatus;
  proximityStatus?: LocalAutomationProximityStatus | null;
  devices?: unknown[];
  results?: LocalAutomationActionResult[];
  payload?: LocalAutomationNotifySessionEvent;
  level?: string;
  message?: string;
  trigger?: string;
  reason?: string;
  detail?: string;
}

const MAX_RULE_DEBUG_HITS = 40;
const MAX_RULE_DEBUG_TEXT_CHARS = 200;
const MAX_PROXIMITY_DEVICES = 32;
const MAX_PROXIMITY_DETAIL_CHARS = 240;
const MAC_BLUETOOTH_SETTINGS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Bluetooth';
const WIN_BLUETOOTH_SETTINGS_URL = 'ms-settings:bluetooth';

function sanitizeTextBound(raw: unknown, maxChars = MAX_PROXIMITY_DETAIL_CHARS): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return [...trimmed].slice(0, maxChars).join('');
}

function sanitizeProximityStatus(raw: LocalAutomationProximityStatus | null | undefined): LocalAutomationProximityStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const devices = Array.isArray(raw.devices) ? raw.devices.slice(0, MAX_PROXIMITY_DEVICES) : [];
  const lastEvent = raw.lastEvent && typeof raw.lastEvent === 'object'
    ? {
        ...raw.lastEvent,
        detail: sanitizeTextBound(raw.lastEvent.detail) ?? '',
      }
    : null;
  return {
    ...raw,
    bleError: sanitizeTextBound(raw.bleError),
    bleCompanionName: sanitizeTextBound(raw.bleCompanionName, 128),
    devices,
    lastEvent,
  };
}

function sanitizeRuleStatus(raw: LocalAutomationRuleStatus): LocalAutomationRuleStatus {
  const hits = Array.isArray(raw.lastRecognizedTexts) ? raw.lastRecognizedTexts : undefined;
  const totalHits = typeof raw.lastScanTotalHits === 'number' && Number.isFinite(raw.lastScanTotalHits)
    ? Math.max(0, Math.floor(raw.lastScanTotalHits))
    : hits?.length;
  const boundedHits = hits
    ? hits.slice(0, MAX_RULE_DEBUG_HITS).map((entry) => ({
        ...entry,
        text: typeof entry.text === 'string'
          ? [...entry.text].slice(0, MAX_RULE_DEBUG_TEXT_CHARS).join('')
          : '',
      }))
    : undefined;
  return {
    ...raw,
    ...(typeof totalHits === 'number' ? { lastScanTotalHits: totalHits } : {}),
    ...(boundedHits !== undefined ? { lastRecognizedTexts: boundedHits } : {}),
  };
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function normalizeLoopbackOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!isLoopbackHost(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function extractSetCookieValue(headers: Headers, cookieName: string): string | null {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  const rawList = typeof withGetSetCookie.getSetCookie === 'function'
    ? withGetSetCookie.getSetCookie()
    : (() => {
        const single = headers.get('set-cookie');
        return single ? [single] : [];
      })();
  for (const headerLine of rawList) {
    for (const part of headerLine.split(',')) {
      const seg = part.split(';', 1)[0]?.trim() ?? '';
      const eqIdx = seg.indexOf('=');
      if (eqIdx <= 0) continue;
      if (seg.slice(0, eqIdx).trim() === cookieName) {
        const val = seg.slice(eqIdx + 1).trim();
        if (val) return val;
      }
    }
  }
  return null;
}

function extractLocalPanelCsrf(html: string): string | null {
  const match = /"csrf"\s*:\s*"((?:\\.|[^"\\])+)"/.exec(html);
  if (!match?.[1]) return null;
  try {
    const decoded = JSON.parse(`"${match[1]}"`) as unknown;
    return typeof decoded === 'string' && decoded.trim() ? decoded.trim() : null;
  } catch {
    return null;
  }
}

function escapeAppleScriptString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function quoteSh(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function quotePsSingle(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function resolveLocalAutomationBinaryPath({
  explicitPath,
  env = process.env,
  platform = process.platform,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? null,
}: {
  explicitPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resourcesPath?: string | null;
} = {}): string | null {
  const exeName = platform === 'win32' ? 'imcodes-local-automation.exe' : 'imcodes-local-automation';
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (env.IMCODES_LOCAL_AUTOMATION_BIN?.trim()) candidates.push(env.IMCODES_LOCAL_AUTOMATION_BIN.trim());
  if (resourcesPath?.trim()) {
    candidates.push(path.join(resourcesPath.trim(), exeName));
  }
  candidates.push(
    path.resolve(process.cwd(), 'target', 'release', exeName),
    path.resolve(process.cwd(), 'target', 'debug', exeName),
  );
  return candidates.find((c) => existsSync(c)) ?? null;
}

export function resolveVisionOcrBinaryPath({
  explicitPath,
  env = process.env,
  platform = process.platform,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? null,
}: {
  explicitPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resourcesPath?: string | null;
} = {}): string | null {
  if (platform !== 'darwin') return null;
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (env.IMCODES_VISION_OCR_BIN?.trim()) candidates.push(env.IMCODES_VISION_OCR_BIN.trim());
  if (resourcesPath?.trim()) {
    candidates.push(path.join(resourcesPath.trim(), 'imcodes-vision-ocr'));
  }
  return candidates.find((c) => existsSync(c)) ?? null;
}

export function resolveEdgeBinaryPath({
  explicitPath,
  env = process.env,
  platform = process.platform,
  existsFn = existsSync,
}: {
  explicitPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsFn?: (p: string) => boolean;
} = {}): string | null {
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (env.IMCODES_EDGE_BIN?.trim()) candidates.push(env.IMCODES_EDGE_BIN.trim());
  if (platform === 'darwin') {
    candidates.push(
      '/Library/Application Support/imcodes-node/IM.codes Node.app/Contents/MacOS/imcodes-node-macos',
      '/Library/Application Support/imcodes-node/imcodes-node-macos',
      '/Library/Application Support/imcodes-node/imcodes-edge',
      '/usr/local/bin/imcodes-node-macos',
      '/usr/local/bin/imcodes-edge',
      '/opt/homebrew/bin/imcodes-edge',
    );
  } else if (platform === 'win32') {
    const programFiles = env.ProgramFiles?.trim() || 'C:\\Program Files';
    const programData = env.ProgramData?.trim() || 'C:\\ProgramData';
    candidates.push(
      path.join(programFiles, 'IM.codes', 'node', 'imcodes-edge.exe'),
      path.join(programFiles, 'IM.codes', 'node', 'imcodes-node.exe'),
      path.join(programData, 'IM.codes', 'node', 'imcodes-edge.exe'),
      path.join(programData, 'imcodes-node', 'imcodes-node.exe'),
      path.join(programData, 'IM.codes', 'imcodes-edge.exe'),
    );
  } else if (platform === 'linux') {
    candidates.push(
      '/usr/local/bin/imcodes-edge',
      '/opt/imcodes-node/imcodes-edge',
      '/var/lib/imcodes-node/imcodes-node',
    );
  }
  return candidates.find((c) => existsFn(c)) ?? null;
}

export function resolveEdgeStateDir({
  explicitStateDir,
  env = process.env,
  platform = process.platform,
  isRoot = typeof process.getuid === 'function' && process.getuid() === 0,
  existsFn = existsSync,
}: {
  explicitStateDir?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isRoot?: boolean;
  existsFn?: (p: string) => boolean;
} = {}): string | null {
  if (explicitStateDir?.trim()) return explicitStateDir.trim();
  if (env.IMCODES_EDGE_STATE_DIR?.trim()) return env.IMCODES_EDGE_STATE_DIR.trim();

  const hasMarker = (dir: string): boolean => (
    existsFn(path.join(dir, 'credential.json'))
    || existsFn(path.join(dir, 'public-identity.json'))
  );

  if (platform === 'win32') {
    const programData = env.ProgramData?.trim() || 'C:\\ProgramData';
    const rustDefault = path.join(programData, 'IM.codes', 'node');
    const legacyDir = path.join(programData, 'imcodes-node');
    if (hasMarker(rustDefault)) return rustDefault;
    if (hasMarker(legacyDir)) return legacyDir;
    return null;
  }

  const rootDefault = '/etc/imcodes/node';
  const legacyDir = platform === 'darwin'
    ? '/Library/Application Support/imcodes-node'
    : '/var/lib/imcodes-node';
  const candidates: string[] = [];
  if (isRoot) {
    candidates.push(rootDefault);
  } else {
    candidates.push(rootDefault);
    if (env.HOME?.trim()) {
      candidates.push(path.join(env.HOME.trim(), '.imcodes', 'node'));
    }
  }
  candidates.push(legacyDir);

  return candidates.find((dir) => hasMarker(dir)) ?? null;
}

function execFileAsync(file: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout ?? ''));
      },
    );
  });
}

async function defaultRunElevatedGrant(
  edgeBin: string,
  args: readonly string[],
  timeoutMs: number,
  platform: NodeJS.Platform,
  isRoot: boolean,
): Promise<{ ok: true; stdout: string } | { ok: false; error: LocalAutomationProximityErrorCode }> {
  if (isRoot) {
    try {
      const stdout = await execFileAsync(edgeBin, args, timeoutMs);
      return { ok: true, stdout };
    } catch {
      return { ok: false, error: 'grant_failed' };
    }
  }
  if (platform === 'darwin') {
    const shellCmd = [edgeBin, ...args].map(quoteSh).join(' ');
    const script = `do shell script "${escapeAppleScriptString(shellCmd)}" with administrator privileges`;
    try {
      const stdout = await execFileAsync(OSASCRIPT, ['-e', script], timeoutMs);
      return { ok: true, stdout };
    } catch (error) {
      const err = error as { message?: string; stderr?: string; code?: unknown };
      const text = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
      if (/user canceled|-128|cancelled/i.test(text)) {
        return { ok: false, error: 'elevation_declined' };
      }
      if (err?.code === 'ENOENT') return { ok: false, error: 'admin_required' };
      return { ok: false, error: 'grant_failed' };
    }
  }
  if (platform === 'win32') {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'imcodes-prox-grant-'));
    const outFile = path.join(tempDir, 'out.json');
    try {
      const argListPs = args.map(quotePsSingle).join(', ');
      const psScript = [
        `$p = Start-Process -FilePath ${quotePsSingle(edgeBin)} -ArgumentList @(${argListPs}) -Verb RunAs -Wait -PassThru -RedirectStandardOutput ${quotePsSingle(outFile)}`,
        'if ($null -eq $p) { exit 2 }',
        'exit $p.ExitCode',
      ].join('; ');
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        timeoutMs,
      );
      if (!existsSync(outFile)) return { ok: false, error: 'grant_failed' };
      const stdout = readFileSync(outFile, 'utf8');
      return { ok: true, stdout };
    } catch (error) {
      const err = error as { message?: string; stderr?: string };
      const text = `${err?.stderr ?? ''} ${err?.message ?? ''}`;
      if (/canceled|cancelled|1223|operation was canceled/i.test(text)) {
        return { ok: false, error: 'elevation_declined' };
      }
      return { ok: false, error: 'grant_failed' };
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (platform === 'linux') {
    try {
      const stdout = await execFileAsync(PKEXEC, [edgeBin, ...args], timeoutMs);
      return { ok: true, stdout };
    } catch (error) {
      const err = error as { code?: unknown; status?: number; stderr?: string; message?: string };
      if (err?.code === 'ENOENT') return { ok: false, error: 'admin_required' };
      if (err?.status === 126 || err?.status === 127 || /dismissed|cancel/i.test(`${err?.stderr ?? ''} ${err?.message ?? ''}`)) {
        return { ok: false, error: 'elevation_declined' };
      }
      return { ok: false, error: 'grant_failed' };
    }
  }
  return { ok: false, error: 'unsupported_platform' };
}

function mapEdgeProximityError(raw: unknown): LocalAutomationProximityErrorCode {
  switch (String(raw ?? '').trim()) {
    case 'screen_locked':
      return 'screen_locked';
    case 'remote_control_locked':
      return 'remote_control_locked';
    case 'proximity_authorization_required':
      return 'proximity_authorization_required';
    case 'unsupported_platform':
      return 'unsupported_platform';
    case 'auto_unlock_not_configured':
      return 'auto_unlock_not_configured';
    default:
      return 'request_failed';
  }
}

export function createPcAppLocalAutomationController(
  deps: PcAppLocalAutomationControllerDeps,
): PcAppLocalAutomationController {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchImpl ?? fetch;
  const spawnFn: LocalAutomationSpawnFn = deps.spawnImpl ?? ((cmd, args, opts) => (
    spawn(cmd, [...args], { env: opts.env, stdio: opts.stdio, windowsHide: true }) as unknown as ChildProcess & LocalAutomationChildProcessLike
  ));
  const checkIsRoot = deps.isRoot ?? (() => typeof process.getuid === 'function' && process.getuid() === 0);
  const runGrant: LocalAutomationGrantRunner = deps.runElevatedGrant ?? (
    (edgeBin, args, timeoutMs) => defaultRunElevatedGrant(edgeBin, args, timeoutMs, platform, checkIsRoot())
  );
  const localPanelOrigin = normalizeLoopbackOrigin(deps.localPanelBaseUrl ?? DEFAULT_LOCAL_PANEL_BASE_URL);
  const configPath = path.join(deps.userDataDir, CONFIG_FILE_NAME);
  const tokenEncPath = path.join(deps.userDataDir, TOKEN_ENCRYPTED_FILE_NAME);
  const tokenRawPath = path.join(deps.userDataDir, TOKEN_FALLBACK_FILE_NAME);
  const proofSecretEncPath = path.join(deps.userDataDir, PROOF_SECRET_ENCRYPTED_FILE_NAME);
  const proofSecretRawPath = path.join(deps.userDataDir, PROOF_SECRET_FALLBACK_FILE_NAME);
  const proofPcIdPath = path.join(deps.userDataDir, PROOF_PC_ID_FILE_NAME);
  const logFn = deps.log ?? (() => {});

  let child: LocalAutomationChildProcessLike | null = null;
  let rl: ReadlineInterface | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let stopping = false;
  let registeredIpc: PcAppIpcMainLike | null = null;
  let consecutiveCrashes = 0;
  let unavailableReason: LocalAutomationUnavailableReason | null = null;
  let helperPath: string | null = null;
  let running = false;
  let configLoadedFromHelper = false;
  let configLoadedFromDisk = false;
  const loadInitialConfigFromDisk = (): LocalAutomationConfig => {
    if (!existsSync(configPath)) return createDefaultLocalAutomationConfig();
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<LocalAutomationConfig>;
      if (parsed && typeof parsed === 'object') {
        const base = createDefaultLocalAutomationConfig();
        configLoadedFromDisk = true;
        return {
          ...base,
          ...parsed,
          bluetooth: { ...base.bluetooth, ...(parsed.bluetooth ?? {}) },
          phoneKeywordRules: Array.isArray(parsed.phoneKeywordRules) ? parsed.phoneKeywordRules : base.phoneKeywordRules,
        };
      }
    } catch {
      // Leave default in memory until helper publishes real state_snapshot.
    }
    return createDefaultLocalAutomationConfig();
  };
  let currentConfig: LocalAutomationConfig = loadInitialConfigFromDisk();
  let pcLocked = false;
  let bluetoothDevices: PairedBluetoothDeviceInfo[] = [];
  let phoneDevices: ConnectedPhoneDeviceInfo[] = [];
  let ruleStatuses: LocalAutomationRuleStatus[] = [];
  let proximityStatus: LocalAutomationProximityStatus | null = null;
  let lastError: string | null = null;
  let lastUnlockBlockReason: LocalAutomationUnlockBlockReason | null = null;
  let lastUnlockBlockDetail: string | null = null;
  let cachedReadiness: LocalProximityUnlockReadiness = {
    supported: platform === 'darwin' || platform === 'win32',
    enabled: false,
    autoUnlockConfigured: false,
    edgeReachable: false,
  };
  const pendingRpcs = new Map<string, PendingRpc>();

  const loadStoredSecretFiles = (encPath: string, rawPath: string): string | null => {
    try {
      if (existsSync(encPath) && deps.safeStorage?.isEncryptionAvailable()) {
        const decrypted = deps.safeStorage.decryptString(readFileSync(encPath));
        return decrypted.trim() || null;
      }
      if (existsSync(rawPath)) {
        const raw = readFileSync(rawPath, 'utf8').trim();
        return raw || null;
      }
    } catch {
      return null;
    }
    return null;
  };

  const clearSecretFiles = (encPath: string, rawPath: string): void => {
    for (const p of [encPath, rawPath]) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        // Ignore cleanup errors.
      }
    }
  };

  const saveSecretFiles = async (encPath: string, rawPath: string, value: string): Promise<void> => {
    mkdirSync(deps.userDataDir, { recursive: true });
    clearSecretFiles(encPath, rawPath);
    if (deps.safeStorage?.isEncryptionAvailable()) {
      const encrypted = deps.safeStorage.encryptString(value);
      writeFileSync(encPath, encrypted, { mode: 0o600 });
      if (platform !== 'win32') await chmod(encPath, 0o600).catch(() => {});
      return;
    }
    writeFileSync(rawPath, value, { encoding: 'utf8', mode: 0o600 });
    if (platform !== 'win32') await chmod(rawPath, 0o600).catch(() => {});
  };

  const loadStoredToken = (): string | null => loadStoredSecretFiles(tokenEncPath, tokenRawPath);
  const saveStoredToken = (token: string): Promise<void> => saveSecretFiles(tokenEncPath, tokenRawPath, token);
  const clearStoredToken = (): void => clearSecretFiles(tokenEncPath, tokenRawPath);

  const loadStoredProofSecret = (): string | null => loadStoredSecretFiles(proofSecretEncPath, proofSecretRawPath);
  const saveStoredProofSecret = (secret: string): Promise<void> => saveSecretFiles(proofSecretEncPath, proofSecretRawPath, secret);
  const clearStoredProofSecret = (): void => clearSecretFiles(proofSecretEncPath, proofSecretRawPath);

  const loadOrCreatePcId = (): string => {
    try {
      if (existsSync(proofPcIdPath)) {
        const existing = readFileSync(proofPcIdPath, 'utf8').trim();
        if (existing && /^[A-Za-z0-9._:-]{1,128}$/.test(existing)) return existing;
      }
    } catch {
      // Regenerate below.
    }
    mkdirSync(deps.userDataDir, { recursive: true });
    const pcId = `pc_${randomUUID().replaceAll('-', '')}`;
    writeFileSync(proofPcIdPath, pcId, { encoding: 'utf8', mode: 0o600 });
    return pcId;
  };

  const buildSnapshot = (): LocalAutomationState => ({
    available: Boolean(helperPath) && unavailableReason !== 'binary_missing',
    running,
    reason: running ? null : unavailableReason,
    helperPath,
    configPath,
    config: currentConfig,
    pcLocked,
    bluetoothDevices,
    phoneDevices,
    ruleStatuses: [...ruleStatuses],
    proximityStatus: proximityStatus ? { ...proximityStatus, devices: [...proximityStatus.devices] } : null,
    proximityUnlockEnabled: cachedReadiness.enabled && Boolean(loadStoredToken()),
    proximityUnlock: { ...cachedReadiness },
    proximityUnlockProofPaired: Boolean(loadStoredProofSecret()),
    lastUnlockBlockReason,
    lastUnlockBlockDetail,
    lastError,
  });

  const emitChanged = (): void => {
    deps.sendToRenderer?.(PC_APP_LOCAL_AUTOMATION_CHANNELS.changed, buildSnapshot());
  };

  const rejectAllPending = (reason: string): void => {
    for (const [, pending] of pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    pendingRpcs.clear();
  };

  const sendRawCommand = (cmd: Record<string, unknown>): boolean => {
    if (!child?.stdin) return false;
    try {
      child.stdin.write(`${JSON.stringify(cmd)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const sendRpc = (cmd: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<RpcIncomingEvent> => {
    if (!child?.stdin || !running) {
      return Promise.reject(new Error(unavailableReason ?? 'helper_not_running'));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(id);
        reject(new Error('rpc_timeout'));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pendingRpcs.set(id, { timer, resolve, reject });
      if (!sendRawCommand({ ...cmd, id })) {
        clearTimeout(timer);
        pendingRpcs.delete(id);
        reject(new Error('rpc_write_failed'));
      }
    });
  };

  const handleIncomingEvent = (ev: RpcIncomingEvent): void => {
    if (ev.event === 'state_snapshot') {
      consecutiveCrashes = 0;
      if (ev.config) {
        currentConfig = ev.config;
        configLoadedFromHelper = true;
      }
      if (typeof ev.pcLocked === 'boolean') pcLocked = ev.pcLocked;
      if (Array.isArray(ev.bluetoothDevices)) bluetoothDevices = ev.bluetoothDevices;
      if (Array.isArray(ev.phoneDevices)) phoneDevices = ev.phoneDevices;
      if (Array.isArray(ev.ruleStatuses)) {
        ruleStatuses = ev.ruleStatuses
          .filter((s): s is LocalAutomationRuleStatus => Boolean(s && typeof s.ruleId === 'string'))
          .map(sanitizeRuleStatus);
      }
      if ('proximityStatus' in ev) {
        proximityStatus = sanitizeProximityStatus(ev.proximityStatus);
      }
      lastError = null;
      emitChanged();
    } else if (ev.event === 'proximity_status' && ev.status && typeof ev.status === 'object') {
      proximityStatus = sanitizeProximityStatus(ev.status as LocalAutomationProximityStatus);
      emitChanged();
    } else if (ev.event === 'rule_status' && ev.status && typeof (ev.status as LocalAutomationRuleStatus).ruleId === 'string') {
      const nextStatus = sanitizeRuleStatus(ev.status as LocalAutomationRuleStatus);
      const idx = ruleStatuses.findIndex((s) => s.ruleId === nextStatus.ruleId);
      if (idx >= 0) {
        const copy = [...ruleStatuses];
        copy[idx] = nextStatus;
        ruleStatuses = copy;
      } else {
        ruleStatuses = [...ruleStatuses, nextStatus];
      }
      emitChanged();
    } else if (ev.event === 'bluetooth_devices' && Array.isArray(ev.devices)) {
      bluetoothDevices = ev.devices as PairedBluetoothDeviceInfo[];
      emitChanged();
    } else if (ev.event === 'phone_devices' && Array.isArray(ev.devices)) {
      phoneDevices = ev.devices as ConnectedPhoneDeviceInfo[];
      emitChanged();
    } else if (ev.event === 'notify_session' && ev.payload) {
      deps.sendToRenderer?.(PC_APP_LOCAL_AUTOMATION_CHANNELS.notifySession, ev.payload);
    } else if (ev.event === 'proximity_unlock_blocked') {
      lastUnlockBlockReason = ev.reason === 'phone_locked' ? 'phone_locked' : 'proof_failed';
      lastUnlockBlockDetail = typeof ev.detail === 'string' && ev.detail.trim() ? ev.detail.trim() : null;
      emitChanged();
    } else if (ev.event === 'action_result' && ev.trigger === 'bluetooth_near') {
      const unlocked = Array.isArray(ev.results) && ev.results.some((r) => r.actionType === 'unlock_pc' && r.ok);
      if (unlocked && (lastUnlockBlockReason || lastUnlockBlockDetail)) {
        lastUnlockBlockReason = null;
        lastUnlockBlockDetail = null;
        emitChanged();
      }
    } else if (ev.event === 'log' && ev.message) {
      const lvl = ev.level === 'error' ? 'error' : ev.level === 'warn' ? 'warn' : 'info';
      logFn(lvl, `[local-automation] ${ev.message}`);
    } else if (ev.event === 'ack' && ev.ok === false && ev.error) {
      lastError = ev.error;
    }

    if (typeof ev.id === 'string' && pendingRpcs.has(ev.id)) {
      // For refresh_devices, phone_devices arrives right after bluetooth_devices with the same id.
      if (ev.event === 'bluetooth_devices') return;
      const pending = pendingRpcs.get(ev.id)!;
      pendingRpcs.delete(ev.id);
      clearTimeout(pending.timer);
      pending.resolve(ev);
    }
  };

  const stopChildOnly = (): void => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    rl?.close();
    rl = null;
    const active = child;
    child = null;
    running = false;
    configLoadedFromHelper = false;
    if (active) {
      try {
        active.stdin?.write(`${JSON.stringify({ cmd: 'shutdown' })}\n`);
      } catch {
        // Ignore write failure during teardown.
      }
      try {
        active.kill('SIGTERM');
      } catch {
        // Ignore kill errors.
      }
    }
    rejectAllPending('helper_stopped');
  };

  const startChild = (): void => {
    if (stopping || child) return;
    helperPath = resolveLocalAutomationBinaryPath({
      explicitPath: deps.helperBinaryPath,
      env,
      platform,
      resourcesPath: deps.resourcesPath,
    });
    if (!helperPath) {
      unavailableReason = 'binary_missing';
      running = false;
      emitChanged();
      return;
    }
    const args = ['serve', '--config', configPath];
    const ocrPath = resolveVisionOcrBinaryPath({
      explicitPath: deps.ocrBinaryPath,
      env,
      platform,
      resourcesPath: deps.resourcesPath,
    });
    if (ocrPath) {
      args.push('--ocr-bin', ocrPath);
    }
    const childEnv: NodeJS.ProcessEnv = { ...env };
    const storedToken = loadStoredToken();
    if (storedToken) {
      args.push('--unlock-token-env', UNLOCK_TOKEN_ENV_NAME);
      childEnv[UNLOCK_TOKEN_ENV_NAME] = storedToken;
    } else {
      delete childEnv[UNLOCK_TOKEN_ENV_NAME];
    }
    const storedProofSecret = loadStoredProofSecret();
    if (storedProofSecret) {
      args.push('--unlock-proof-secret-env', PROOF_SECRET_ENV_NAME);
      childEnv[PROOF_SECRET_ENV_NAME] = storedProofSecret;
    } else {
      delete childEnv[PROOF_SECRET_ENV_NAME];
    }

    try {
      mkdirSync(deps.userDataDir, { recursive: true });
      const proc = spawnFn(helperPath, args, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      child = proc;
      running = true;
      unavailableReason = null;
      if (proc.stdout) {
        rl = createInterface({ input: proc.stdout });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const parsed = JSON.parse(trimmed) as RpcIncomingEvent;
            handleIncomingEvent(parsed);
          } catch {
            // Ignore non-JSON noise lines.
          }
        });
      }
      proc.on('exit', () => {
        if (child !== proc) return;
        rl?.close();
        rl = null;
        child = null;
        running = false;
        rejectAllPending('helper_exited');
        if (stopping) return;
        unavailableReason = 'helper_exited';
        consecutiveCrashes += 1;
        emitChanged();
        if (consecutiveCrashes <= MAX_CONSECUTIVE_CRASHES) {
          const delay = RESTART_BACKOFF_MS[Math.min(consecutiveCrashes - 1, RESTART_BACKOFF_MS.length - 1)] ?? 5_000;
          restartTimer = setTimeout(() => {
            restartTimer = null;
            startChild();
          }, delay);
          if (typeof restartTimer.unref === 'function') restartTimer.unref();
        }
      });
      proc.on('error', () => {
        if (child !== proc) return;
        rl?.close();
        rl = null;
        child = null;
        running = false;
        unavailableReason = 'spawn_failed';
        rejectAllPending('spawn_failed');
        emitChanged();
      });
      emitChanged();
    } catch {
      child = null;
      running = false;
      unavailableReason = 'spawn_failed';
      emitChanged();
    }
  };

  const restartChildWithCurrentToken = (): void => {
    if (stopping) return;
    stopChildOnly();
    consecutiveCrashes = 0;
    startChild();
  };

  const bootstrapLocalPanel = async (): Promise<{ cookie: string; csrf: string } | null> => {
    if (!localPanelOrigin) return null;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), LOCAL_PANEL_TIMEOUT_MS);
      try {
        const res = await fetchFn(`${localPanelOrigin}/`, {
          method: 'GET',
          redirect: 'error',
          signal: ctrl.signal,
        });
        if (!res.ok || res.redirected) return null;
        const cookie = extractSetCookieValue(res.headers, LOCAL_PANEL_COOKIE_NAME);
        const csrf = extractLocalPanelCsrf(await res.text());
        if (!cookie || !csrf) return null;
        return { cookie, csrf };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return null;
    }
  };

  const refreshProximityReadiness = async (): Promise<LocalProximityUnlockReadiness> => {
    if (!localPanelOrigin) {
      cachedReadiness = {
        supported: platform === 'darwin' || platform === 'win32',
        enabled: false,
        autoUnlockConfigured: false,
        edgeReachable: false,
      };
      return cachedReadiness;
    }
    const auth = await bootstrapLocalPanel();
    if (!auth) {
      cachedReadiness = { ...cachedReadiness, edgeReachable: false };
      return cachedReadiness;
    }
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), LOCAL_PANEL_TIMEOUT_MS);
      try {
        const res = await fetchFn(`${localPanelOrigin}/api/state`, {
          method: 'GET',
          headers: { cookie: `${LOCAL_PANEL_COOKIE_NAME}=${auth.cookie}` },
          redirect: 'error',
          signal: ctrl.signal,
        });
        if (!res.ok || res.redirected) {
          cachedReadiness = { ...cachedReadiness, edgeReachable: false };
          return cachedReadiness;
        }
        const json = await res.json().catch(() => null) as {
          localProximityUnlock?: {
            supported?: unknown;
            enabled?: unknown;
            autoUnlockConfigured?: unknown;
          } | null;
        } | null;
        const lpu = json?.localProximityUnlock;
        cachedReadiness = {
          supported: lpu?.supported === true,
          enabled: lpu?.enabled === true,
          autoUnlockConfigured: lpu?.autoUnlockConfigured === true,
          edgeReachable: true,
        };
        return cachedReadiness;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      cachedReadiness = { ...cachedReadiness, edgeReachable: false };
      return cachedReadiness;
    }
  };

  const postLocalPanelAction = async (
    payload: Record<string, unknown>,
  ): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; error: LocalAutomationProximityErrorCode }> => {
    if (!localPanelOrigin) return { ok: false, error: 'edge_unreachable' };
    const auth = await bootstrapLocalPanel();
    if (!auth) return { ok: false, error: 'edge_unreachable' };
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), LOCAL_PANEL_TIMEOUT_MS);
      try {
        const res = await fetchFn(`${localPanelOrigin}/api/action`, {
          method: 'POST',
          headers: {
            cookie: `${LOCAL_PANEL_COOKIE_NAME}=${auth.cookie}`,
            origin: localPanelOrigin,
            [LOCAL_PANEL_CSRF_HEADER]: auth.csrf,
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
          redirect: 'error',
          signal: ctrl.signal,
        });
        const json = await res.json().catch(() => ({})) as Record<string, unknown>;
        if (!res.ok || json.ok !== true) {
          return { ok: false, error: mapEdgeProximityError(json.error) };
        }
        return { ok: true, json };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return { ok: false, error: 'edge_unreachable' };
    }
  };

  const getState = async (): Promise<LocalAutomationState> => {
    await refreshProximityReadiness();
    if (running) {
      await sendRpc({ cmd: 'get_state' }).catch(() => {});
    }
    return buildSnapshot();
  };

  const validateBluetoothHysteresis = (cfg: LocalAutomationConfig): string | null => {
    const bt = cfg?.bluetooth;
    if (!bt) return 'invalid_bluetooth_config';
    if (bt.unlockThresholdDbm <= bt.lockThresholdDbm) {
      return 'unlock_threshold_must_exceed_lock_threshold';
    }
    return null;
  };

  let configWriteQueue: Promise<unknown> = Promise.resolve();
  const enqueueConfigWrite = <T,>(task: () => Promise<T>): Promise<T> => {
    const run = configWriteQueue.then(task, task);
    configWriteQueue = run.then(() => undefined, () => undefined);
    return run;
  };

  const ensureInitialConfigLoaded = async (): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (configLoadedFromHelper) return { ok: true };
    if (running) {
      await sendRpc({ cmd: 'get_state' }).catch(() => {});
    }
    if (!configLoadedFromHelper && !configLoadedFromDisk && existsSync(configPath)) {
      return { ok: false, error: 'config_not_ready' };
    }
    return { ok: true };
  };

  const updateConfig = async (config: LocalAutomationConfig): Promise<LocalAutomationCommandResult> => enqueueConfigWrite(async () => {
    const err = validateBluetoothHysteresis(config);
    if (err) return { ok: false, error: err };
    const ready = await ensureInitialConfigLoaded();
    if (!ready.ok) return ready;
    // Preserve fields owned by independent RPC paths (phoneKeywordRules via upsertRule/deleteRule,
    // autoUnlockEnabled via setProximityUnlockEnabled) so a stale full-config snapshot can never
    // clobber a concurrent rule or proximity-unlock update.
    const mergedConfig: LocalAutomationConfig = {
      ...config,
      bluetooth: {
        ...config.bluetooth,
        autoUnlockEnabled: currentConfig.bluetooth.autoUnlockEnabled,
      },
      phoneKeywordRules: currentConfig.phoneKeywordRules,
    };
    try {
      const res = await sendRpc({ cmd: 'update_config', config: mergedConfig });
      if (res.ok === false) return { ok: false, error: res.error ?? 'update_failed' };
      currentConfig = mergedConfig;
      if (!mergedConfig.bluetooth.requireDeviceUnlocked) {
        lastUnlockBlockReason = null;
        lastUnlockBlockDetail = null;
      }
      lastError = null;
      emitChanged();
      return { ok: true, state: buildSnapshot() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'update_failed' };
    }
  });

  const upsertRule = async (rule: LocalAutomationPhoneKeywordRule): Promise<LocalAutomationCommandResult> => enqueueConfigWrite(async () => {
    const ready = await ensureInitialConfigLoaded();
    if (!ready.ok) return ready;
    try {
      const res = await sendRpc({ cmd: 'upsert_rule', rule });
      if (res.ok === false) return { ok: false, error: res.error ?? 'upsert_failed' };
      const idx = currentConfig.phoneKeywordRules.findIndex((r) => r.id === rule.id);
      const nextRules = [...currentConfig.phoneKeywordRules];
      if (idx >= 0) nextRules[idx] = rule;
      else nextRules.push(rule);
      currentConfig = { ...currentConfig, phoneKeywordRules: nextRules };
      lastError = null;
      emitChanged();
      return { ok: true, state: buildSnapshot() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'upsert_failed' };
    }
  });

  const deleteRule = async (ruleId: string): Promise<LocalAutomationCommandResult> => enqueueConfigWrite(async () => {
    const ready = await ensureInitialConfigLoaded();
    if (!ready.ok) return ready;
    try {
      const res = await sendRpc({ cmd: 'delete_rule', rule_id: ruleId });
      if (res.ok === false) return { ok: false, error: res.error ?? 'delete_failed' };
      currentConfig = {
        ...currentConfig,
        phoneKeywordRules: currentConfig.phoneKeywordRules.filter((r) => r.id !== ruleId),
      };
      ruleStatuses = ruleStatuses.filter((s) => s.ruleId !== ruleId);
      lastError = null;
      emitChanged();
      return { ok: true, state: buildSnapshot() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'delete_failed' };
    }
  });

  const refreshDevices = async (): Promise<LocalAutomationCommandResult> => {
    await refreshProximityReadiness();
    if (!running) {
      emitChanged();
      return { ok: true, state: buildSnapshot() };
    }
    try {
      await sendRpc({ cmd: 'refresh_devices' });
      return { ok: true, state: buildSnapshot() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'refresh_failed' };
    }
  };

  const writeConfigAtomic = (cfg: LocalAutomationConfig): void => {
    mkdirSync(deps.userDataDir, { recursive: true });
    const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(cfg, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, configPath);
  };

  const persistAutoUnlockEnabled = async (enabled: boolean): Promise<void> => {
    let baseCfg = currentConfig;
    if (!running && existsSync(configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<LocalAutomationConfig>;
        if (parsed && typeof parsed === 'object' && parsed.bluetooth && typeof parsed.bluetooth === 'object') {
          baseCfg = {
            ...currentConfig,
            ...parsed,
            bluetooth: { ...currentConfig.bluetooth, ...parsed.bluetooth },
          };
        }
      } catch {
        // Fall back to in-memory currentConfig when disk file is unreadable/corrupt.
      }
    }
    const nextCfg: LocalAutomationConfig = {
      ...baseCfg,
      bluetooth: {
        ...baseCfg.bluetooth,
        autoUnlockEnabled: enabled,
      },
    };
    currentConfig = nextCfg;
    if (running) {
      const rpcRes = await sendRpc({ cmd: 'update_config', config: nextCfg }).catch(() => null);
      if (rpcRes && rpcRes.ok !== false) {
        return;
      }
    }
    try {
      writeConfigAtomic(nextCfg);
    } catch {
      // Ignore write failures; snapshot still reflects updated in-memory flag.
    }
  };

  const setProximityUnlockEnabled = async (enabled: boolean): Promise<LocalAutomationCommandResult> => enqueueConfigWrite(async () => {
    if (!enabled) {
      const actionRes = await postLocalPanelAction({
        action: 'set_local_proximity_unlock',
        enabled: false,
      });
      clearStoredToken();
      await refreshProximityReadiness();
      await persistAutoUnlockEnabled(false);
      if (running) restartChildWithCurrentToken();
      else emitChanged();
      if (!actionRes.ok) {
        return { ok: false, error: actionRes.error };
      }
      return { ok: true, state: buildSnapshot() };
    }

    const edgeBin = resolveEdgeBinaryPath({ explicitPath: deps.edgeBinaryPath, env, platform });
    if (!edgeBin) {
      return { ok: false, error: 'edge_binary_missing' };
    }
    const edgeStateDir = resolveEdgeStateDir({
      explicitStateDir: deps.edgeStateDir,
      env,
      platform,
      isRoot: checkIsRoot(),
    });
    const grantArgs = edgeStateDir
      ? ['proximity-unlock-grant', '--state-dir', edgeStateDir, '--json']
      : ['proximity-unlock-grant', '--json'];
    const grantRes = await runGrant(edgeBin, grantArgs, GRANT_ELEVATION_TIMEOUT_MS);
    if (!grantRes.ok) {
      return { ok: false, error: grantRes.error };
    }
    let authorizationGrant = '';
    try {
      const parsed = JSON.parse(grantRes.stdout.trim()) as { ok?: unknown; grant?: unknown; error?: unknown };
      if (parsed.ok !== true || typeof parsed.grant !== 'string' || !parsed.grant.trim()) {
        return { ok: false, error: mapEdgeProximityError(parsed.error) };
      }
      authorizationGrant = parsed.grant.trim();
    } catch {
      return { ok: false, error: 'grant_failed' };
    }

    const actionRes = await postLocalPanelAction({
      action: 'set_local_proximity_unlock',
      enabled: true,
      authorizationGrant,
    });
    if (!actionRes.ok) {
      return { ok: false, error: actionRes.error };
    }
    const token = typeof actionRes.json.token === 'string' ? actionRes.json.token.trim() : '';
    if (!token) {
      return { ok: false, error: 'request_failed' };
    }
    await saveStoredToken(token);
    await refreshProximityReadiness();
    await persistAutoUnlockEnabled(true);
    if (running) restartChildWithCurrentToken();
    else emitChanged();
    return { ok: true, state: buildSnapshot() };
  });

  const getProximityPairQr = async (): Promise<LocalAutomationProximityPairQrResult> => {
    try {
      let secret = loadStoredProofSecret();
      let generated = false;
      if (!secret) {
        secret = randomBytes(PROOF_SECRET_BYTE_LEN).toString('base64url');
        await saveStoredProofSecret(secret);
        generated = true;
      }
      const pcId = loadOrCreatePcId();
      const pcName = (os.hostname() || pcId).trim().slice(0, 128);
      const params = new URLSearchParams({
        v: '1',
        pc: pcId,
        k: secret,
        n: pcName,
      });
      const uri = `${PROXIMITY_PAIR_URI_SCHEME}?${params.toString()}`;
      if (generated && running) restartChildWithCurrentToken();
      else emitChanged();
      return { ok: true, uri, pcId, pcName };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'pair_qr_failed' };
    }
  };

  const clearProximityPairSecret = async (): Promise<LocalAutomationCommandResult> => {
    clearStoredProofSecret();
    lastUnlockBlockReason = null;
    lastUnlockBlockDetail = null;
    proximityStatus = null;
    if (running) restartChildWithCurrentToken();
    else emitChanged();
    return { ok: true, state: buildSnapshot() };
  };

  const openBluetoothSettings = async (): Promise<{ ok: boolean; error?: string }> => {
    const targetUrl = platform === 'darwin'
      ? MAC_BLUETOOTH_SETTINGS_URL
      : platform === 'win32'
        ? WIN_BLUETOOTH_SETTINGS_URL
        : null;
    if (!targetUrl || !deps.openExternalUrl) {
      return { ok: false, error: 'unsupported_platform' };
    }
    try {
      await deps.openExternalUrl(targetUrl);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'open_settings_failed' };
    }
  };

  const testAction = async (actions: LocalAutomationAction[]): Promise<LocalAutomationCommandResult> => {
    try {
      const res = await sendRpc({ cmd: 'trigger_action_test', actions });
      return { ok: true, results: res.results ?? [], state: buildSnapshot() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'test_failed' };
    }
  };

  const notifyPcLockState = (locked: boolean): void => {
    pcLocked = Boolean(locked);
    if (running) {
      sendRawCommand({ cmd: 'notify_pc_lock_state', locked: pcLocked });
    }
  };

  const assertTrusted = (event: PcAppIpcInvokeEventLike): void => {
    if (!deps.isTrustedSender(event)) {
      throw new Error('untrusted_local_automation_ipc_sender');
    }
  };

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (registeredIpc && registeredIpc !== ipcMain) {
      unregisterIpc(registeredIpc);
    }
    for (const ch of [
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getState,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.updateConfig,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.upsertRule,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.deleteRule,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.refreshDevices,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.setProximityUnlockEnabled,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getProximityPairQr,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.clearProximityPairSecret,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.openBluetoothSettings,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.testAction,
    ]) {
      ipcMain.removeHandler?.(ch);
    }
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.getState, async (event) => {
      assertTrusted(event);
      return getState();
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.updateConfig, async (event, config) => {
      assertTrusted(event);
      return updateConfig(config as LocalAutomationConfig);
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.upsertRule, async (event, rule) => {
      assertTrusted(event);
      return upsertRule(rule as LocalAutomationPhoneKeywordRule);
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.deleteRule, async (event, ruleId) => {
      assertTrusted(event);
      return deleteRule(String(ruleId ?? ''));
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.refreshDevices, async (event) => {
      assertTrusted(event);
      return refreshDevices();
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.setProximityUnlockEnabled, async (event, enabled) => {
      assertTrusted(event);
      return setProximityUnlockEnabled(Boolean(enabled));
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.getProximityPairQr, async (event) => {
      assertTrusted(event);
      return getProximityPairQr();
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.clearProximityPairSecret, async (event) => {
      assertTrusted(event);
      return clearProximityPairSecret();
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.openBluetoothSettings, async (event) => {
      assertTrusted(event);
      return openBluetoothSettings();
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.testAction, async (event, actions) => {
      assertTrusted(event);
      return testAction(Array.isArray(actions) ? (actions as LocalAutomationAction[]) : []);
    });
    registeredIpc = ipcMain;
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    for (const ch of [
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getState,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.updateConfig,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.upsertRule,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.deleteRule,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.refreshDevices,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.setProximityUnlockEnabled,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getProximityPairQr,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.clearProximityPairSecret,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.openBluetoothSettings,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.testAction,
    ]) {
      ipcMain.removeHandler?.(ch);
    }
    if (registeredIpc === ipcMain) registeredIpc = null;
  };

  const start = (): void => {
    stopping = false;
    startChild();
  };

  const stop = (): void => {
    stopping = true;
    stopChildOnly();
  };

  if (deps.autoStart) {
    start();
  }

  return {
    start,
    stop,
    getState,
    updateConfig,
    upsertRule,
    deleteRule,
    refreshDevices,
    setProximityUnlockEnabled,
    getProximityPairQr,
    clearProximityPairSecret,
    openBluetoothSettings,
    testAction,
    notifyPcLockState,
    registerIpc,
    unregisterIpc,
  };
}
