import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { guardChildStdin, safeWriteChildStdin } from './child-stdin.js';
import {
  defaultRunElevatedGrant,
  mapEdgeProximityError,
  resolveEdgeBinaryPath,
  resolveEdgeStateDir,
  resolveLocalAutomationBinaryPath,
  resolveVisionOcrBinaryPath,
  type LocalAutomationGrantRunner,
} from './local-automation-paths.js';
import {
  LOCAL_AUTOMATION_DEFAULTS,
  LOCAL_AUTOMATION_IOS_WIFI_PAIR_MODES,
  PC_APP_LOCAL_AUTOMATION_CHANNELS,
  createDefaultLocalAutomationConfig,
  type ConnectedPhoneDeviceInfo,
  type LocalAutomationAction,
  type LocalAutomationActionResult,
  type LocalAutomationCommandResult,
  type LocalAutomationConfig,
  type LocalAutomationForegroundAppInfo,
  type LocalAutomationForegroundAppResult,
  type LocalAutomationIosWifiPairMode,
  type LocalAutomationIosWifiPairingPhase,
  type LocalAutomationIosWifiPairingState,
  type LocalAutomationNotifySessionEvent,
  type LocalAutomationPairIosWifiOptions,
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

export {
  PC_APP_LOCAL_AUTOMATION_CHANNELS,
  resolveEdgeBinaryPath,
  resolveEdgeStateDir,
  resolveLocalAutomationBinaryPath,
  resolveVisionOcrBinaryPath,
  type LocalAutomationGrantRunner,
};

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
  pairIosWifi: (options?: LocalAutomationPairIosWifiOptions) => Promise<LocalAutomationCommandResult>;
  getPhoneForegroundApp: (deviceId: string) => Promise<LocalAutomationForegroundAppResult>;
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
  foregroundApp?: LocalAutomationForegroundAppInfo | null;
  deviceId?: string | null;
  ruleStatuses?: LocalAutomationRuleStatus[];
  status?: LocalAutomationRuleStatus | LocalAutomationProximityStatus | string;
  proximityStatus?: LocalAutomationProximityStatus | null;
  udid?: string | null;
  mode?: string;
  pin?: string | null;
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
    keepAwakeActive: Boolean(raw.keepAwakeActive),
    devices,
    lastEvent,
  };
}

function sanitizeForegroundApp(raw: unknown): LocalAutomationForegroundAppInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as LocalAutomationForegroundAppInfo;
  const bundleId = sanitizeTextBound(candidate.bundleId, 128);
  const name = sanitizeTextBound(candidate.name, 128);
  if (!bundleId && !name) return null;
  return { bundleId, name };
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
  const foregroundApp = sanitizeForegroundApp(raw.foregroundApp) ?? undefined;
  const appFilterStatus = sanitizeTextBound(raw.appFilterStatus, 64);
  return {
    ...raw,
    ...(typeof totalHits === 'number' ? { lastScanTotalHits: totalHits } : {}),
    ...(boundedHits !== undefined ? { lastRecognizedTexts: boundedHits } : {}),
    ...(foregroundApp !== undefined ? { foregroundApp } : {}),
    ...(raw.appFilterStatus !== undefined ? { appFilterStatus } : {}),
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
  let iosWifiPairing: LocalAutomationIosWifiPairingState | null = null;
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
    iosWifiPairing: iosWifiPairing ? { ...iosWifiPairing } : null,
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

  const sendRawCommand = (cmd: Record<string, unknown>): boolean =>
    safeWriteChildStdin(child?.stdin, `${JSON.stringify(cmd)}\n`);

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

  const nowMs = deps.now ?? Date.now;

  const markActiveIosWifiPairingFailed = (error: string): boolean => {
    if (!iosWifiPairing?.active) return false;
    iosWifiPairing = {
      ...iosWifiPairing,
      active: false,
      status: 'failed',
      error: sanitizeTextBound(error) ?? 'ios_wifi_pairing_failed',
      updatedAtMs: nowMs(),
    };
    return true;
  };

  const normalizeIosWifiPairPhase = (raw: unknown): LocalAutomationIosWifiPairingPhase => {
    if (raw === 'started' || raw === 'pin_ready' || raw === 'paired' || raw === 'failed') return raw;
    return 'failed';
  };

  const handleIncomingEvent = (ev: RpcIncomingEvent): void => {
    if (ev.event === 'ios_wifi_pairing_status') {
      const phase = normalizeIosWifiPairPhase(ev.status);
      const active = phase === 'started' || phase === 'pin_ready';
      iosWifiPairing = {
        active,
        udid: sanitizeTextBound(ev.udid, 128),
        mode: sanitizeTextBound(ev.mode, 32) ?? 'auto',
        status: phase,
        pin: sanitizeTextBound(ev.pin, 32),
        error: sanitizeTextBound(ev.error),
        updatedAtMs: nowMs(),
      };
      emitChanged();
      // Intermediate ios_wifi_pairing_status events share the RPC id with the terminal ack;
      // never resolve pendingRpcs until the final ack arrives.
      return;
    }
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
    markActiveIosWifiPairingFailed('helper_stopped');
    if (active) {
      safeWriteChildStdin(active.stdin, `${JSON.stringify({ cmd: 'shutdown' })}\n`);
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
      guardChildStdin(proc.stdin);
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
        const failedPairing = markActiveIosWifiPairingFailed('helper_exited');
        rejectAllPending('helper_exited');
        if (stopping) {
          if (failedPairing) emitChanged();
          return;
        }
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
        markActiveIosWifiPairingFailed('spawn_failed');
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
        keepAwakeWhileNear: Boolean(config.bluetooth.keepAwakeWhileNear),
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

  const pairIosWifi = async (options?: LocalAutomationPairIosWifiOptions): Promise<LocalAutomationCommandResult> => {
    const rawMode = options?.mode ?? 'auto';
    if (!LOCAL_AUTOMATION_IOS_WIFI_PAIR_MODES.includes(rawMode as LocalAutomationIosWifiPairMode)) {
      return { ok: false, error: 'invalid_ios_wifi_pair_mode' };
    }
    const mode = rawMode as LocalAutomationIosWifiPairMode;
    const minSec = LOCAL_AUTOMATION_DEFAULTS.iosWifiPairMinTimeoutSec;
    const maxSec = LOCAL_AUTOMATION_DEFAULTS.iosWifiPairMaxTimeoutSec;
    const defaultSec = LOCAL_AUTOMATION_DEFAULTS.iosWifiPairDefaultTimeoutSec;
    const bufferSec = LOCAL_AUTOMATION_DEFAULTS.iosWifiPairRpcTimeoutBufferSec;
    const rawTimeout = Number(options?.timeoutSec);
    const timeoutSec = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.max(minSec, Math.min(maxSec, Math.round(rawTimeout)))
      : defaultSec;
    const deviceId = sanitizeTextBound(options?.deviceId, 128);
    const hostName = sanitizeTextBound(options?.hostName, 128);
    if (!running) {
      return { ok: false, error: unavailableReason ?? 'helper_not_running' };
    }
    const rpcTimeoutMs = Math.max(
      (minSec + bufferSec) * 1000,
      Math.min((maxSec + bufferSec) * 1000, (timeoutSec + bufferSec) * 1000),
    );
    const payload: Record<string, unknown> = {
      cmd: 'pair_ios_wifi',
      mode,
      timeoutSec,
    };
    if (deviceId) payload.deviceId = deviceId;
    if (hostName) payload.hostName = hostName;

    try {
      const res = await sendRpc(payload, rpcTimeoutMs);
      if (res.ok === false) {
        const err = res.error ?? 'ios_wifi_pairing_failed';
        if (err !== 'ios_wifi_pairing_in_progress' && markActiveIosWifiPairingFailed(err)) {
          emitChanged();
        }
        return { ok: false, error: err };
      }
      return { ok: true, state: buildSnapshot() };
    } catch (error) {
      const err = error instanceof Error ? error.message : 'ios_wifi_pairing_failed';
      if (err !== 'ios_wifi_pairing_in_progress' && markActiveIosWifiPairingFailed(err)) {
        emitChanged();
      }
      return { ok: false, error: err };
    }
  };

  const getPhoneForegroundApp = async (deviceId: string): Promise<LocalAutomationForegroundAppResult> => {
    const trimmed = sanitizeTextBound(deviceId, 128);
    if (!trimmed) {
      return { ok: false, error: 'device_id_required' };
    }
    if (!running) {
      return { ok: false, error: unavailableReason ?? 'helper_not_running' };
    }
    try {
      const res = await sendRpc({ cmd: 'get_foreground_app', deviceId: trimmed }, 12_000);
      if (res.ok) {
        const foregroundApp = sanitizeForegroundApp(res.foregroundApp);
        if (foregroundApp) {
          return { ok: true, foregroundApp };
        }
        return { ok: false, error: 'foreground_app_unavailable' };
      }
      return { ok: false, error: res.error ?? 'foreground_app_unavailable' };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'foreground_app_unavailable',
      };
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
      PC_APP_LOCAL_AUTOMATION_CHANNELS.pairIosWifi,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getPhoneForegroundApp,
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
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.pairIosWifi, async (event, options) => {
      assertTrusted(event);
      const raw = options && typeof options === 'object' && !Array.isArray(options)
        ? (options as LocalAutomationPairIosWifiOptions)
        : undefined;
      return pairIosWifi(raw);
    });
    ipcMain.handle(PC_APP_LOCAL_AUTOMATION_CHANNELS.getPhoneForegroundApp, async (event, deviceId) => {
      assertTrusted(event);
      return getPhoneForegroundApp(typeof deviceId === 'string' ? deviceId : '');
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
      PC_APP_LOCAL_AUTOMATION_CHANNELS.pairIosWifi,
      PC_APP_LOCAL_AUTOMATION_CHANNELS.getPhoneForegroundApp,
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
    pairIosWifi,
    getPhoneForegroundApp,
    notifyPcLockState,
    registerIpc,
    unregisterIpc,
  };
}
