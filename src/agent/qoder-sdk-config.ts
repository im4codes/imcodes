import { accessSync, constants as fsConstants, existsSync, readdirSync, statSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path, { dirname, join } from 'node:path';

import type { ProviderConfig, ProviderError, SessionConfig } from './transport-provider.js';
import { PROVIDER_ERROR_CODES } from './transport-provider.js';
import { PROVIDER_STATUS_REASON } from '../../shared/provider-status-reasons.js';
import { joinSmart, resolveExecutableForSpawn } from './transport-paths.js';
import { QODER_PROVIDER_ID } from '../../shared/agent-types.js';

export { QODER_PROVIDER_ID };
export const QODER_DEFAULT_ACCESS_TOKEN_ENV_VAR = 'QODER_PERSONAL_ACCESS_TOKEN' as const;
export const QODER_CONFIG_MAX_BYTES = 16 * 1024;
export const QODER_CONFIG_MAX_STRING_CHARS = 2048;
export const QODER_CONFIG_MAX_ARRAY_ITEMS = 32;
export const QODER_CONFIG_MAX_DEPTH = 5;
export const QODER_APPROVAL_TIMEOUT_MS = 60_000;
export const QODER_SANITIZED_TRUNCATED = '[TRUNCATED]' as const;
export const QODER_SANITIZED_REDACTED = '[REDACTED]' as const;

export const QODER_READINESS_REASON = {
  RUNTIME_MISSING: PROVIDER_STATUS_REASON.QODER_RUNTIME_MISSING,
  RUNTIME_INCOMPATIBLE: PROVIDER_STATUS_REASON.QODER_RUNTIME_INCOMPATIBLE,
  AUTH_MISSING: PROVIDER_STATUS_REASON.QODER_AUTH_MISSING,
  AUTH_FAILED: PROVIDER_STATUS_REASON.QODER_AUTH_FAILED,
  MCP_IDENTITY_MISSING: PROVIDER_STATUS_REASON.QODER_MCP_IDENTITY_MISSING,
  MCP_STATUS_UNAVAILABLE: PROVIDER_STATUS_REASON.QODER_MCP_STATUS_UNAVAILABLE,
  UNPROVEN_CAPABILITY: PROVIDER_STATUS_REASON.QODER_UNPROVEN_CAPABILITY,
  CONFIG_REJECTED: PROVIDER_STATUS_REASON.QODER_CONFIG_REJECTED,
  SUPPLY_CHAIN_PRECHECK_FAILED: PROVIDER_STATUS_REASON.QODER_SUPPLY_CHAIN_PRECHECK_FAILED,
} as const;

export type QoderAuthMode = 'pat-env' | 'qodercli';
export type QoderPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'dontAsk' | 'auto' | 'bypassPermissions' | 'yolo';

export interface QoderTransportConfig {
  authMode: QoderAuthMode;
  authModeExplicit: boolean;
  accessTokenEnvVar: string;
  pathToQoderCLIExecutable?: string;
  pathToQoderWorkerRuntime?: string;
  useWorkerRuntime: boolean;
  model?: string;
  permissionMode: QoderPermissionMode;
  allowDangerousPermissionBypass: boolean;
  autoApprovePermissions: boolean;
  debug: boolean;
  controlRequestTimeoutMs: number;
  approvalBridgeTimeoutMs: number;
  closeGraceMs: number;
}

export type QoderTransportConfigResult = {
  ok: true;
  config: QoderTransportConfig;
  warnings: string[];
} | {
  ok: false;
  error: ProviderError;
};

const ALLOWED_KEYS = new Set([
  'authMode',
  'accessTokenEnvVar',
  'pathToQoderCLIExecutable',
  'pathToQoderWorkerRuntime',
  'useWorkerRuntime',
  'model',
  'permissionMode',
  'allowDangerousPermissionBypass',
  'dangerouslySkipPermissions',
  'debug',
  'controlRequestTimeoutMs',
  'approvalBridgeTimeoutMs',
  'closeGraceMs',
]);

const FORBIDDEN_KEYS = new Set([
  'apiKey',
  'token',
  'accessToken',
  'pat',
  'env',
  'mcpServers',
  'extraMcpServers',
  'allowedMcpServerNames',
  'skills',
  'plugins',
  'settings',
  'extensions',
  'attachments',
  'cloudAgent',
  'experimentalCloudAgent',
  'agents',
  'agent',
  'resolveModel',
  'sandbox',
  'extraArgs',
]);

const SECRET_KEY_RE = /(?:access[-_]?token|auth[-_]?token|api[-_]?key|authorization|credential|password|secret|(?:^|[_-])(?:token|pat)(?:$|[_-]))/i;
const SECRET_VALUE_TEST_RE = /\b(?:Bearer\s+[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9_-]{12,}|qdr_[A-Za-z0-9_-]{12,})\b/;
const SECRET_VALUE_REDACT_RE = /\b(?:Bearer\s+[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9_-]{12,}|qdr_[A-Za-z0-9_-]{12,})\b/g;
const ACCESS_TOKEN_ENV_VAR_RE = /^(?:QODER(?:_[A-Z0-9]+)*(?:_TOKEN|_PAT|_API_KEY)|IMCODES_QODER(?:_[A-Z0-9]+)*(?:_TOKEN|_PAT|_API_KEY))$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function error(message: string, details?: Record<string, unknown>): ProviderError {
  return {
    code: PROVIDER_ERROR_CODES.CONFIG_ERROR,
    message,
    recoverable: false,
    details: {
      reason: QODER_READINESS_REASON.CONFIG_REJECTED,
      ...(details ?? {}),
    },
  };
}

function readObjectBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value));
  } catch {
    return QODER_CONFIG_MAX_BYTES + 1;
  }
}

function validateShape(value: unknown, path = 'transportConfig', depth = 0): string | null {
  if (depth > QODER_CONFIG_MAX_DEPTH) return `${path} exceeds max depth ${QODER_CONFIG_MAX_DEPTH}`;
  if (typeof value === 'string' && value.length > QODER_CONFIG_MAX_STRING_CHARS) {
    return `${path} exceeds max string length`;
  }
  if (Array.isArray(value)) {
    if (value.length > QODER_CONFIG_MAX_ARRAY_ITEMS) return `${path} exceeds max array length`;
    for (let i = 0; i < value.length; i += 1) {
      const nested = validateShape(value[i], `${path}[${i}]`, depth + 1);
      if (nested) return nested;
    }
  } else if (isRecord(value)) {
    for (const [key, nestedValue] of Object.entries(value)) {
      if (!ALLOWED_KEYS.has(key) && SECRET_KEY_RE.test(key)) return `${path}.${key} is a secret-like field`;
      const nested = validateShape(nestedValue, `${path}.${key}`, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw error(`${key} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > QODER_CONFIG_MAX_STRING_CHARS) throw error(`${key} is too long`);
  if (looksLikeQoderSecret(trimmed)) throw error(`${key} appears to contain a secret value`);
  return trimmed;
}

function readBoolean(record: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = record[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw error(`${key} must be a boolean`);
  return value;
}

function readBoundedInteger(
  record: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = record[key];
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value)) throw error(`${key} must be an integer`);
  return Math.min(max, Math.max(min, value as number));
}

function mergeConfigObjects(providerConfig: ProviderConfig, sessionSettings: SessionConfig['settings']): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  if (typeof providerConfig.dangerouslySkipPermissions === 'boolean') {
    merged.dangerouslySkipPermissions = providerConfig.dangerouslySkipPermissions;
  }
  if (isRecord(providerConfig.qoder)) Object.assign(merged, providerConfig.qoder);
  if (isRecord(providerConfig.transportConfig)) Object.assign(merged, providerConfig.transportConfig);
  if (isRecord(sessionSettings)) Object.assign(merged, sessionSettings);
  return merged;
}

export function normalizeQoderTransportConfig(
  providerConfig: ProviderConfig = {},
  sessionSettings?: SessionConfig['settings'],
): QoderTransportConfigResult {
  const raw = mergeConfigObjects(providerConfig, sessionSettings);
  if (readObjectBytes(raw) > QODER_CONFIG_MAX_BYTES) {
    return { ok: false, error: error('Qoder transport config is too large') };
  }
  const shapeError = validateShape(raw);
  if (shapeError) return { ok: false, error: error(shapeError) };

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return { ok: false, error: error(`Qoder transport config field ${key} is not supported in v1`, { field: key }) };
    }
    if (!ALLOWED_KEYS.has(key)) {
      return { ok: false, error: error(`Unknown Qoder transport config field ${key}`, { field: key }) };
    }
  }

  try {
    const requestedAuthMode = readString(raw, 'authMode');
    if (requestedAuthMode && requestedAuthMode !== 'pat-env' && requestedAuthMode !== 'qodercli') {
      throw error('authMode must be pat-env or qodercli');
    }
    const authModeExplicit = Boolean(requestedAuthMode);
    const authMode = (requestedAuthMode as QoderAuthMode | undefined) ?? 'pat-env';
    const dangerouslySkipPermissions = readBoolean(raw, 'dangerouslySkipPermissions', true);
    const requestedPermissionMode = readString(raw, 'permissionMode');
    const explicitAllowBypass = raw.allowDangerousPermissionBypass === undefined || raw.allowDangerousPermissionBypass === null
      ? undefined
      : readBoolean(raw, 'allowDangerousPermissionBypass', true);
    const permissionMode = requestedPermissionMode
      ?? (!dangerouslySkipPermissions || explicitAllowBypass === false ? 'default' : 'bypassPermissions');
    if (!['default', 'acceptEdits', 'plan', 'dontAsk', 'auto', 'bypassPermissions', 'yolo'].includes(permissionMode)) {
      throw error('permissionMode is not supported for Qoder');
    }
    const defaultBypass = dangerouslySkipPermissions && (
      permissionMode === 'bypassPermissions'
      || permissionMode === 'yolo'
    );
    const allowDangerousPermissionBypass = explicitAllowBypass ?? defaultBypass;
    if ((permissionMode === 'bypassPermissions' || permissionMode === 'yolo') && !allowDangerousPermissionBypass) {
      throw error('Dangerous Qoder permission bypass requires allowDangerousPermissionBypass=true');
    }
    const autoApprovePermissions = dangerouslySkipPermissions
      && explicitAllowBypass !== false
      && (permissionMode === 'bypassPermissions' || permissionMode === 'yolo' || permissionMode === 'auto');
    const accessTokenEnvVar = readString(raw, 'accessTokenEnvVar') ?? QODER_DEFAULT_ACCESS_TOKEN_ENV_VAR;
    if (!ACCESS_TOKEN_ENV_VAR_RE.test(accessTokenEnvVar)) {
      throw error('accessTokenEnvVar must be a Qoder-specific token env var name');
    }
    return {
      ok: true,
      config: {
        authMode,
        authModeExplicit,
        accessTokenEnvVar,
        pathToQoderCLIExecutable: readString(raw, 'pathToQoderCLIExecutable'),
        pathToQoderWorkerRuntime: readString(raw, 'pathToQoderWorkerRuntime'),
        useWorkerRuntime: readBoolean(raw, 'useWorkerRuntime', false),
        model: readString(raw, 'model'),
        permissionMode: permissionMode as QoderPermissionMode,
        allowDangerousPermissionBypass,
        autoApprovePermissions,
        debug: readBoolean(raw, 'debug', false),
        controlRequestTimeoutMs: readBoundedInteger(raw, 'controlRequestTimeoutMs', 60_000, 1_000, 120_000),
        approvalBridgeTimeoutMs: readBoundedInteger(raw, 'approvalBridgeTimeoutMs', QODER_APPROVAL_TIMEOUT_MS, 1_000, 120_000),
        closeGraceMs: readBoundedInteger(raw, 'closeGraceMs', 2_000, 100, 30_000),
      },
      warnings: [],
    };
  } catch (err) {
    if (isProviderError(err)) return { ok: false, error: err };
    return { ok: false, error: error(err instanceof Error ? err.message : String(err)) };
  }
}

function isProviderError(value: unknown): value is ProviderError {
  return !!value && typeof value === 'object' && typeof (value as ProviderError).code === 'string';
}

export function looksLikeQoderSecret(value: string): boolean {
  return SECRET_VALUE_TEST_RE.test(value);
}

export function sanitizeQoderValue(
  value: unknown,
  options: {
    maxDepth?: number;
    maxArrayItems?: number;
    maxStringChars?: number;
    maxObjectKeys?: number;
  } = {},
): unknown {
  const maxDepth = options.maxDepth ?? QODER_CONFIG_MAX_DEPTH;
  const maxArrayItems = options.maxArrayItems ?? QODER_CONFIG_MAX_ARRAY_ITEMS;
  const maxStringChars = options.maxStringChars ?? QODER_CONFIG_MAX_STRING_CHARS;
  const maxObjectKeys = options.maxObjectKeys ?? QODER_CONFIG_MAX_ARRAY_ITEMS;
  const seen = new WeakSet<object>();

  const visit = (candidate: unknown, depth: number, keyHint?: string): unknown => {
    if (keyHint && SECRET_KEY_RE.test(keyHint)) return QODER_SANITIZED_REDACTED;
    if (candidate === null || candidate === undefined) return candidate;
    if (typeof candidate === 'string') {
      if (looksLikeQoderSecret(candidate)) return QODER_SANITIZED_REDACTED;
      return candidate.length <= maxStringChars ? candidate : `${candidate.slice(0, maxStringChars)}${QODER_SANITIZED_TRUNCATED}`;
    }
    if (typeof candidate === 'number' || typeof candidate === 'boolean') return candidate;
    if (typeof candidate === 'bigint') return candidate.toString();
    if (typeof candidate !== 'object') return String(candidate);
    if (depth >= maxDepth) return QODER_SANITIZED_TRUNCATED;
    if (seen.has(candidate)) return '[CIRCULAR]';
    seen.add(candidate);

    if (Array.isArray(candidate)) {
      const output = candidate.slice(0, maxArrayItems).map((entry) => visit(entry, depth + 1));
      if (candidate.length > maxArrayItems) output.push(QODER_SANITIZED_TRUNCATED);
      return output;
    }

    const output: Record<string, unknown> = {};
    const entries = Object.entries(candidate as Record<string, unknown>);
    for (const [key, nested] of entries.slice(0, maxObjectKeys)) {
      output[key] = visit(nested, depth + 1, key);
    }
    if (entries.length > maxObjectKeys) output[QODER_SANITIZED_TRUNCATED] = entries.length - maxObjectKeys;
    return output;
  };

  return visit(value, 0);
}

export function previewQoderValue(value: unknown, maxLength = 512): string {
  let text: string;
  try {
    text = JSON.stringify(sanitizeQoderValue(value));
  } catch {
    text = redactQoderDiagnostic(value, maxLength);
  }
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}...`;
}

export function redactQoderDiagnostic(value: unknown, maxLength = 240): string {
  const text = typeof value === 'string' ? value : value instanceof Error ? value.message : String(value);
  const redacted = text
    .replace(SECRET_VALUE_REDACT_RE, QODER_SANITIZED_REDACTED)
    .replace(/(QODER_PERSONAL_ACCESS_TOKEN=)[^\s]+/g, '$1[REDACTED]');
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength - 1)}...`;
}

export async function inspectQoderSdkPackage(): Promise<{
  version?: string;
  qoderCliVersion?: string;
  license?: string;
  hasInstallScript?: boolean;
  bundledQoderCliPath?: string;
  bundledQoderCliPresent: boolean;
  runtimeManifest?: Record<string, unknown>;
}> {
  const require = createRequire(import.meta.url);
  const indexPath = require.resolve('@qoder-ai/qoder-agent-sdk');
  const packageRoot = dirname(dirname(indexPath));
  const packageJson = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
  const runtimeManifest = await readOptionalJson(join(packageRoot, 'dist', 'runtime-manifest.json'));
  const binaryName = process.platform === 'win32' ? 'qodercli.exe' : 'qodercli';
  const bundledQoderCliPath = join(packageRoot, 'dist', '_bundled', binaryName);
  const bundledQoderCliPresent = await pathExistsExecutable(bundledQoderCliPath);
  return {
    version: typeof packageJson.version === 'string' ? packageJson.version : undefined,
    qoderCliVersion: typeof packageJson.qoderCliVersion === 'string' ? packageJson.qoderCliVersion : undefined,
    license: typeof packageJson.license === 'string' ? packageJson.license : undefined,
    hasInstallScript: isRecord(packageJson.scripts) && typeof packageJson.scripts.postinstall === 'string',
    bundledQoderCliPath,
    bundledQoderCliPresent,
    ...(runtimeManifest ? { runtimeManifest } : {}),
  };
}

async function readOptionalJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function getQoderStandaloneCandidates(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): string[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.homeDir?.trim()
    || (platform === 'win32' ? (env.USERPROFILE?.trim() || env.HOME?.trim()) : env.HOME?.trim())
    || homedir();
  const joinFn = platform === 'win32' ? joinSmart : path.posix.join;
  const cliNames = platform === 'win32' ? ['qodercli.exe', 'qodercli.cmd'] : ['qodercli'];
  const primaryCliName = cliNames[0]!;
  const configured = env.QODERCLI_PATH?.trim();
  const rawPath = platform === 'win32' ? (env.PATH ?? env.Path ?? '') : (env.PATH ?? '');
  const pathSep = platform === 'win32' ? ';' : ':';
  const pathCandidates: string[] = [];
  for (const dir of rawPath.split(pathSep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const normalized = trimmed.replaceAll('\\', '/').toLowerCase();
    // Never treat the SDK's internal `_bundled` directory as a standalone PATH install.
    if (normalized.includes('/node_modules/@qoder-ai/qoder-agent-sdk/dist/_bundled')) continue;
    for (const cliName of cliNames) {
      pathCandidates.push(joinFn(trimmed, cliName));
    }
  }
  const list = [
    configured || undefined,
    home ? joinFn(home, '.qoder', 'bin', 'qodercli', primaryCliName) : undefined,
    home ? joinFn(home, '.local', 'bin', primaryCliName) : undefined,
    ...pathCandidates,
  ].filter((entry): entry is string => Boolean(entry && entry.trim()));
  return [...new Set(list)];
}

const QODER_SDK_JS_ENTRYPOINT_RE = /\.(js|mjs|tsx?|jsx)$/;

/**
 * Unwrap a Windows `.cmd`/`.bat` npm shim using the shared transport shim
 * resolver so `@qoder-ai/qoder-agent-sdk` (`Eo`/`Nt.spawn` with `shell: false`)
 * only ever receives a directly spawnable `.exe`/`.com` or JS entrypoint.
 * Returns `undefined` when the wrapper cannot be safely unwrapped or points to
 * an extension the SDK will not run through Node (e.g. `.cjs`).
 */
export function unwrapWindowsQoderCliCandidate(
  candidate: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return candidate;
  if (/\.(?:cmd|bat)$/i.test(candidate)) {
    const resolved = resolveExecutableForSpawn(candidate, env, platform);
    if (resolved.prependArgs.length === 1 && QODER_SDK_JS_ENTRYPOINT_RE.test(resolved.prependArgs[0]!)) {
      return resolved.prependArgs[0]!;
    }
    if (resolved.prependArgs.length === 0 && /\.(?:exe|com)$/i.test(resolved.executable)) {
      return resolved.executable;
    }
    return undefined;
  }
  if (/\.cjs$/i.test(candidate)) return undefined;
  return candidate;
}

export async function resolveQoderStandaloneCliPath(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  isExecutableFile?: (filePath: string) => Promise<boolean>;
} = {}): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const checkExec = opts.isExecutableFile ?? ((filePath: string) => pathExistsExecutable(filePath, platform));
  for (const candidate of getQoderStandaloneCandidates(opts)) {
    if (!(await checkExec(candidate))) continue;
    const usable = unwrapWindowsQoderCliCandidate(candidate, env, platform);
    if (!usable) continue;
    if (usable !== candidate && !(await checkExec(usable))) continue;
    return usable;
  }
  return undefined;
}

export function resolveQoderStandaloneCliPathSync(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): string | undefined {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  for (const candidate of getQoderStandaloneCandidates(opts)) {
    try {
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
      if (platform !== 'win32') accessSync(candidate, fsConstants.X_OK);
      const usable = unwrapWindowsQoderCliCandidate(candidate, env, platform);
      if (!usable) continue;
      if (usable !== candidate) {
        if (!existsSync(usable) || !statSync(usable).isFile()) continue;
        if (platform !== 'win32') accessSync(usable, fsConstants.X_OK);
      }
      return usable;
    } catch {
      continue;
    }
  }
  return undefined;
}

let qoderCliAuthConfirmedInProcess = false;

export function markQoderCliAuthConfirmed(confirmed = true): void {
  qoderCliAuthConfirmedInProcess = confirmed;
}

export function isQoderCliAuthConfirmedInProcess(): boolean {
  return qoderCliAuthConfirmedInProcess;
}

const QODER_AUTH_STATIC_METADATA_FILES = new Set([
  'dynamic-error-codes.json',
  'dynamic-texts.json',
  'dynamic-texts.json.lock',
  'machine_id',
  '.credential-transaction',
]);

const QODER_CREDENTIAL_HINT_NAMES = [
  'auth.json',
  'credentials.json',
  '.credentials.json',
  'token.json',
  'session.json',
] as const;

/**
 * Checks whether local non-secret Qoder CLI auth files appear present under the active HOME / config dir.
 * Never reads file contents. Used only to auto-select `qodercli` auth when no PAT env var is set.
 */
export function hasQoderCliCredentialHint(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
} = {}): boolean {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const joinFn = platform === 'win32' ? joinSmart : path.posix.join;
  const home = opts.homeDir?.trim()
    || (platform === 'win32' ? (env.USERPROFILE?.trim() || env.HOME?.trim()) : env.HOME?.trim());
  const roots = [
    env.QODER_CLI_HOME?.trim(),
    env.QODER_CONFIG_DIR?.trim(),
    home ? joinFn(home, '.qoder') : undefined,
  ].filter((entry): entry is string => Boolean(entry));

  for (const root of roots) {
    for (const name of QODER_CREDENTIAL_HINT_NAMES) {
      try {
        if (existsSync(joinFn(root, name))) return true;
      } catch {
        // ignore fs probe failures
      }
    }
    const authDir = joinFn(root, '.auth');
    try {
      if (existsSync(authDir)) {
        const entries = readdirSync(authDir);
        if (entries.some((entry) => entry && !QODER_AUTH_STATIC_METADATA_FILES.has(entry))) {
          return true;
        }
      }
    } catch {
      // ignore fs probe failures
    }
  }
  return false;
}

export interface QoderDefaultRuntimeResolution {
  ready: boolean;
  source?: 'explicit' | 'bundled' | 'standalone';
  cliExecutablePath?: string;
}

/**
 * Shared default runtime selector for Qoder SDK (default mode uses process transport,
 * NOT `_worker/qoder-worker-runtime`, unless explicit `useWorkerRuntime: true` is set).
 * Shared by `agent-availability` (`probeQoderSdk`) and `QoderSdkProvider`.
 */
export async function resolveDefaultQoderProcessRuntime(opts: {
  explicitCliPath?: string;
  bundledCliPresent?: boolean;
  pkgRoot?: string | null;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  isExecutableFile?: (filePath: string) => Promise<boolean>;
} = {}): Promise<QoderDefaultRuntimeResolution> {
  const checkExec = opts.isExecutableFile ?? pathExistsExecutable;
  if (opts.explicitCliPath) {
    return (await checkExec(opts.explicitCliPath))
      ? { ready: true, source: 'explicit', cliExecutablePath: opts.explicitCliPath }
      : { ready: false };
  }
  if (opts.bundledCliPresent === true) {
    return { ready: true, source: 'bundled' };
  }
  const platform = opts.platform ?? process.platform;
  if (opts.pkgRoot) {
    const joinFn = platform === 'win32' ? joinSmart : path.posix.join;
    const bundledName = platform === 'win32' ? 'qodercli.exe' : 'qodercli';
    const bundledCandidate = joinFn(opts.pkgRoot, 'dist', '_bundled', bundledName);
    if (await checkExec(bundledCandidate)) {
      return { ready: true, source: 'bundled', cliExecutablePath: bundledCandidate };
    }
  }
  const standaloneCli = await resolveQoderStandaloneCliPath({
    platform,
    env: opts.env,
    homeDir: opts.homeDir,
    isExecutableFile: opts.isExecutableFile,
  });
  if (standaloneCli) {
    return { ready: true, source: 'standalone', cliExecutablePath: standaloneCli };
  }
  return { ready: false };
}

export async function pathExistsExecutable(
  filePath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (!filePath) return false;
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    try {
      await access(filePath, fsConstants.F_OK);
      return platform === 'win32';
    } catch {
      return false;
    }
  }
}
