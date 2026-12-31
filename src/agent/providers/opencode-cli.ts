import { type ChildProcess } from 'node:child_process';
import { spawnWithLinuxOomProtection } from '../../util/linux-oom-score.js';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants as fsConstants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, normalize, posix as posixPath, resolve, sep, win32 as win32Path } from 'node:path';
import {
  listOpenCodeBundledRuntimeCandidates,
  resolveOpenCodeCallerElevatedAsync,
  resolveOpenCodeCallerElevatedSync,
} from '../opencode-cli-path.js';
import { bindSharedProviderProcessResource, type AgentProcessResource } from './agent-process-resource.js';
import { parseNpmCmdShim, resolveBinaryOnWindows, resolveNodePackageRoot } from '../transport-paths.js';
import { PROVIDER_ERROR_CODES, type ProviderConfig, type ProviderError } from '../transport-provider.js';
import { gateChildStream } from '../../util/event-loop-backpressure.js';
import { execFileOffMain } from '../../util/exec-helper.js';
import { killProcessTree } from '../../util/kill-process-tree.js';
import logger from '../../util/logger.js';
import { envWithoutAmbientHookCredential } from '../../../shared/hook-session-credential.js';
import {
  OPENCODE_PRESET_KEY_ENV_PREFIX,
  type OpencodePresetConfig,
} from '../../../shared/cc-presets.js';
import type {
  OpenCodeClientLike,
  OpenCodeMcpServerSpec,
  OpenCodeSdkRuntimeStartResult,
  OpenCodeSdkStartOptions,
} from './opencode-sdk.js';

const LOOPBACK_HOST = '127.0.0.1';
const DEFAULT_CLI_PROBE_TIMEOUT_MS = 3_000;
const PLUGIN_WARMUP_POLL_MS = 75;
const OPENCODE_SERVER_USERNAME = 'opencode';

export const MIN_EMBEDDED_OPENCODE_NODE_MAJOR = 24;

export function parseNodeMajorVersion(nodeVersion = process.versions.node): number {
  return Number.parseInt(String(nodeVersion).split('.')[0] ?? '', 10);
}

export function isEmbeddedOpenCodeRuntimeSupported(options: {
  nodeVersion?: string;
  resolvePackageRoot?: (specifier: string, packageName?: string) => string | null;
} = {}): boolean {
  const major = parseNodeMajorVersion(options.nodeVersion);
  if (!Number.isFinite(major) || major < MIN_EMBEDDED_OPENCODE_NODE_MAJOR) {
    return false;
  }
  const resolveRoot = options.resolvePackageRoot ?? resolveNodePackageRoot;
  return Boolean(resolveRoot('@opencode/sdk', '@opencode/sdk'));
}

export const OPENCODE_TRANSPORT_MODES = {
  HOOK_OVERRIDE: 'hook-override',
  EMBEDDED: 'embedded',
  V2_CLI: 'v2-cli',
  V1_CLI: 'v1-cli',
} as const;

export type OpenCodeTransportMode = typeof OPENCODE_TRANSPORT_MODES[keyof typeof OPENCODE_TRANSPORT_MODES];
export type OpenCodeCliFamily = 'v1' | 'v2';

export interface OpenCodeCliLaunchPlan {
  resolvedPath: string;
  executable: string;
  prependArgs: string[];
  windowsVerbatimArguments?: boolean;
}

export interface OpenCodeCliCommand {
  executable: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export interface OpenCodeCliProbeResult {
  binaryPath: string;
  launchPlan: OpenCodeCliLaunchPlan;
  version: string;
  major: number;
  family: OpenCodeCliFamily;
}

export type OpenCodeTransportResolution =
  | { mode: typeof OPENCODE_TRANSPORT_MODES.HOOK_OVERRIDE; reason: string }
  | { mode: typeof OPENCODE_TRANSPORT_MODES.EMBEDDED; reason: string }
  | { mode: typeof OPENCODE_TRANSPORT_MODES.V2_CLI; cli: OpenCodeCliProbeResult }
  | { mode: typeof OPENCODE_TRANSPORT_MODES.V1_CLI; cli: OpenCodeCliProbeResult };

interface CachedProbeEntry {
  mtimeMs: number;
  size: number;
  launchKey: string;
  result: OpenCodeCliProbeResult;
}

const probeCache = new Map<string, CachedProbeEntry>();

export function resetOpenCodeCliCache(): void {
  probeCache.clear();
}

function safeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function configError(message: string): ProviderError {
  return { code: PROVIDER_ERROR_CODES.CONFIG_ERROR, message, recoverable: false };
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

export function redactSecretText(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
    const encoded = Buffer.from(`${OPENCODE_SERVER_USERNAME}:${secret}`).toString('base64');
    if (encoded) out = out.split(encoded).join('[REDACTED]');
  }
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic [REDACTED]');
  return out;
}

function redactSecretValue(
  value: unknown,
  secrets: readonly (string | undefined)[],
  depth = 0,
  ancestors = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') return redactSecretText(value, secrets);
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'undefined') {
    return value;
  }
  if (typeof value === 'bigint' || typeof value === 'symbol') {
    return redactSecretText(String(value), secrets);
  }
  if (typeof value !== 'object') return '[REDACTED]';
  if (depth >= 12) return '[Truncated]';
  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (value instanceof Error) {
      const errObj: Record<string, unknown> = {
        name: redactSecretText(value.name, secrets),
        message: redactSecretText(value.message, secrets),
      };
      if ('cause' in value && (value as { cause?: unknown }).cause !== undefined) {
        errObj.cause = redactSecretValue((value as { cause?: unknown }).cause, secrets, depth + 1, ancestors);
      }
      return errObj;
    }
    if (Array.isArray(value)) {
      return value.map((item) => redactSecretValue(item, secrets, depth + 1, ancestors));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactSecretText(k, secrets)] = redactSecretValue(v, secrets, depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

export function redactProviderError(error: ProviderError, secrets: readonly (string | undefined)[]): ProviderError {
  const scrubbedMessage = redactSecretText(error.message, secrets);
  const scrubbedDetails = error.details !== undefined ? redactSecretValue(error.details, secrets) : undefined;
  return {
    ...error,
    message: scrubbedMessage,
    ...(scrubbedDetails !== undefined ? { details: scrubbedDetails } : {}),
  };
}

const SENSITIVE_PRESET_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-auth-token',
]);

export function extractOpenCodePresetEnv(
  env?: NodeJS.ProcessEnv | Record<string, string>,
): Record<string, string> | undefined {
  if (!env) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(OPENCODE_PRESET_KEY_ENV_PREFIX) && typeof value === 'string' && value.length > 0) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function extractOpenCodePresetSecrets(
  env?: NodeJS.ProcessEnv | Record<string, string>,
  preset?: OpencodePresetConfig,
): string[] {
  const secrets = new Set<string>();
  const addSecretCandidate = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || /^\{env:[^}]+\}$/.test(trimmed)) return;
    secrets.add(raw);
    secrets.add(trimmed);
    const bearerMatch = trimmed.match(/^Bearer\s+(.+)$/i);
    if (bearerMatch?.[1]?.trim()) secrets.add(bearerMatch[1].trim());
  };
  if (env) {
    for (const [key, value] of Object.entries(env)) {
      if (key.startsWith(OPENCODE_PRESET_KEY_ENV_PREFIX) && typeof value === 'string' && value.trim()) {
        addSecretCandidate(value);
      }
    }
  }
  const headers = preset?.providerConfig?.[preset.providerId]?.options?.headers;
  if (headers) {
    for (const [headerName, headerVal] of Object.entries(headers)) {
      const isNamedSensitive = SENSITIVE_PRESET_HEADER_NAMES.has(headerName.toLowerCase())
        || /(?:^|[-_])(api[-_]?key|auth[-_]?token|access[-_]?token|secret|bearer|token|password|credential)(?:$|[-_])/i.test(headerName);
      if (!isNamedSensitive && !/^\s*Bearer\s+\S+/i.test(headerVal)) continue;
      addSecretCandidate(headerVal);
    }
  }
  return [...secrets];
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsPathExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
  const list = raw
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean)
    .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
  return list.length > 0 ? list : ['.EXE', '.CMD', '.BAT', '.COM'];
}

function joinTargetPath(platform: NodeJS.Platform, base: string, ...parts: string[]): string {
  return platform === 'win32' && !base.startsWith('/') ? win32Path.join(base, ...parts) : posixPath.join(base, ...parts);
}

function isTargetAbsolute(platform: NodeJS.Platform, candidate: string): boolean {
  return platform === 'win32' ? win32Path.isAbsolute(candidate) : isAbsolute(candidate);
}

function targetExtname(platform: NodeJS.Platform, candidate: string): string {
  return platform === 'win32' ? win32Path.extname(candidate) : extname(candidate);
}

function expandCandidatePaths(candidate: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (!candidate) return [];
  if (platform === 'win32') {
    if (targetExtname(platform, candidate)) {
      return [candidate];
    }
    const out: string[] = [];
    for (const ext of windowsPathExtensions(env)) {
      const withExt = `${candidate}${ext.toLowerCase()}`;
      out.push(withExt);
      const withUpperExt = `${candidate}${ext}`;
      if (withUpperExt !== withExt) out.push(withUpperExt);
    }
    out.push(candidate);
    return out;
  }
  return [candidate];
}

function resolveCandidateFile(candidate: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  for (const variant of expandCandidatePaths(candidate, env, platform)) {
    if (isExecutableFile(variant, platform)) return resolve(variant);
  }
  return null;
}

function resolveCommandInDirs(
  name: string,
  dirs: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  for (const dir of dirs) {
    const trimmedDir = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmedDir) continue;
    const resolved = resolveCandidateFile(joinTargetPath(platform, trimmedDir, name), env, platform);
    if (resolved) return resolved;
  }
  return null;
}

function listExplicitCandidatePaths(
  spec: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] {
  if (isTargetAbsolute(platform, spec) || spec.includes('/') || spec.includes('\\')) {
    return expandCandidatePaths(spec, env, platform);
  }
  const pathVar = env.PATH ?? env.Path ?? '';
  const pathDirs = pathVar.split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  const out: string[] = [];
  for (const dir of pathDirs) {
    const trimmedDir = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmedDir) continue;
    out.push(...expandCandidatePaths(joinTargetPath(platform, trimmedDir, spec), env, platform));
  }
  return out;
}

interface OpenCodeSdkCliCandidatePlan {
  authoritative: boolean;
  pathCandidates: string[];
  fallbackCandidates: string[];
}

function buildOpenCodeSdkCliCandidatePlan(options: {
  binaryPath?: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  homeDir: string;
  allowHomeFallback: boolean;
  allowEnvRuntimeOverride?: boolean;
  includeSystemFallback?: boolean;
  execPath?: string;
  daemonRuntimeDir?: string;
  isDaemonRuntimeRoot?: (dirPath: string) => boolean;
}): OpenCodeSdkCliCandidatePlan {
  const { env, platform, homeDir, allowHomeFallback } = options;
  const explicitBinary = safeString(options.binaryPath);
  if (explicitBinary) {
    return {
      authoritative: true,
      pathCandidates: listExplicitCandidatePaths(explicitBinary, env, platform),
      fallbackCandidates: [],
    };
  }
  const envBinary = safeString(env.OPENCODE_BIN);
  if (envBinary) {
    return {
      authoritative: true,
      pathCandidates: listExplicitCandidatePaths(envBinary, env, platform),
      fallbackCandidates: [],
    };
  }

  const pathVar = env.PATH ?? env.Path ?? '';
  const pathDirs = pathVar.split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  const pathCandidates: string[] = [];
  for (const dir of pathDirs) {
    const trimmedDir = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmedDir) continue;
    pathCandidates.push(...expandCandidatePaths(joinTargetPath(platform, trimmedDir, 'opencode'), env, platform));
  }

  const includeSystem = platform === process.platform && options.includeSystemFallback !== false;
  const fallbackCandidates: string[] = [];
  if (platform === 'win32') {
    if (allowHomeFallback) {
      fallbackCandidates.push(joinTargetPath(platform, homeDir, '.opencode', 'bin', 'opencode.exe'));
      const localAppData = safeString(env.LOCALAPPDATA) ?? safeString(env.LocalAppData);
      if (localAppData) {
        fallbackCandidates.push(joinTargetPath(platform, localAppData, 'opencode', 'opencode.exe'));
      }
      fallbackCandidates.push(joinTargetPath(platform, homeDir, 'AppData', 'Local', 'opencode', 'opencode.exe'));
    }
  } else {
    if (allowHomeFallback) {
      fallbackCandidates.push(joinTargetPath(platform, homeDir, '.opencode', 'bin', 'opencode'));
      fallbackCandidates.push(joinTargetPath(platform, homeDir, '.local', 'bin', 'opencode'));
    }
    if (includeSystem && platform === 'darwin') {
      fallbackCandidates.push('/opt/homebrew/bin/opencode');
    }
    if (includeSystem) {
      fallbackCandidates.push('/usr/local/bin/opencode');
    }
  }

  for (const bundledCandidate of listOpenCodeBundledRuntimeCandidates({
    platform,
    env,
    execPath: options.execPath,
    daemonRuntimeDir: options.daemonRuntimeDir,
    allowEnvOverride: options.allowEnvRuntimeOverride ?? allowHomeFallback,
    isDaemonRuntimeRoot: options.isDaemonRuntimeRoot,
  })) {
    if (!fallbackCandidates.includes(bundledCandidate)) {
      fallbackCandidates.push(bundledCandidate);
    }
  }

  return {
    authoritative: false,
    pathCandidates,
    fallbackCandidates,
  };
}

/** Parse additional Windows .cmd/.bat shim variants referencing %~dp0 / %dp0% script entrypoints. */
function parseWindowsCmdShimTarget(cmdPath: string): string | null {
  const parsed = parseNpmCmdShim(cmdPath);
  if (parsed && isExecutableFile(parsed, 'win32')) return parsed;
  let content: string;
  try {
    content = readFileSync(cmdPath, 'utf8');
  } catch {
    return parsed;
  }
  const dp0 = dirname(cmdPath);
  const altMatch = content.match(/"%(?:~)?dp0%?[\\/]([^"]+\.(?:js|mjs|cjs))"/i)
    ?? content.match(/%(?:~)?dp0%?[\\/]([^\s"]+\.(?:js|mjs|cjs))/i);
  if (!altMatch?.[1]) return parsed;
  const inner = altMatch[1].split(/[\\/]/).join(sep);
  return normalize(join(dp0, inner));
}

function resolveWindowsCmdExe(env?: NodeJS.ProcessEnv): string {
  const resolvedEnv = env ?? process.env;
  return safeString(resolvedEnv.COMSPEC)
    ?? `${safeString(resolvedEnv.SystemRoot) ?? 'C:\\Windows'}\\system32\\cmd.exe`;
}

function quoteWindowsCmdToken(token: string, alwaysQuote = false): string {
  if (/[\r\n\0]/.test(token)) {
    throw configError('OpenCode CLI command argument contains invalid control characters');
  }
  if (!alwaysQuote && token.length > 0 && !/[\s"&|<>^()%!]/.test(token)) {
    return token;
  }
  return `"${token.replace(/"/g, '""')}"`;
}

export function buildOpenCodeCliCommand(
  launchPlan: OpenCodeCliLaunchPlan,
  cliArgs: readonly string[],
): OpenCodeCliCommand {
  if (launchPlan.windowsVerbatimArguments) {
    const parts = [
      quoteWindowsCmdToken(launchPlan.resolvedPath, true),
      ...cliArgs.map((arg) => quoteWindowsCmdToken(arg)),
    ];
    return {
      executable: launchPlan.executable,
      args: [...launchPlan.prependArgs, `"${parts.join(' ')}"`],
      windowsVerbatimArguments: true,
    };
  }
  return {
    executable: launchPlan.executable,
    args: [...launchPlan.prependArgs, ...cliArgs],
  };
}

export function buildOpenCodeCliLaunchPlan(
  resolvedPath: string,
  options: { platform?: NodeJS.Platform; nodeExecutable?: string; env?: NodeJS.ProcessEnv } = {},
): OpenCodeCliLaunchPlan {
  const platform = options.platform ?? process.platform;
  const nodeExe = options.nodeExecutable ?? process.execPath;
  const abs = resolve(resolvedPath);
  if (/\.(?:js|mjs|cjs)$/i.test(abs)) {
    return { resolvedPath: abs, executable: nodeExe, prependArgs: [abs] };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(abs)) {
    const scriptPath = parseWindowsCmdShimTarget(abs);
    if (scriptPath && isExecutableFile(scriptPath, platform)) {
      return { resolvedPath: abs, executable: nodeExe, prependArgs: [resolve(scriptPath)] };
    }
    return {
      resolvedPath: abs,
      executable: resolveWindowsCmdExe(options.env),
      prependArgs: ['/d', '/s', '/c'],
      windowsVerbatimArguments: true,
    };
  }
  return { resolvedPath: abs, executable: abs, prependArgs: [] };
}

export function resolveOpenCodeCliBinary(options: {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execPath?: string;
  daemonRuntimeDir?: string;
  isDaemonRuntimeRoot?: (dirPath: string) => boolean;
  isElevated?: boolean;
  includeSystemFallback?: boolean;
  resolveCandidate?: (candidate: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
} = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = safeString(options.homeDir)
    ?? safeString(platform === 'win32' ? (env.USERPROFILE ?? env.HOME) : env.HOME)
    ?? homedir();

  const elevated = options.isElevated !== undefined || platform === process.platform
    ? resolveOpenCodeCallerElevatedSync(platform, {
        env,
        ...(options.isElevated !== undefined ? { isElevated: options.isElevated } : {}),
      })
    : false;
  const allowHomeFallback = Boolean(home && home.trim()) && (!elevated || (platform !== 'win32' && home === '/root'));

  const plan = buildOpenCodeSdkCliCandidatePlan({
    binaryPath: options.binaryPath,
    env,
    platform,
    homeDir: home,
    allowHomeFallback,
    allowEnvRuntimeOverride: !elevated,
    includeSystemFallback: options.includeSystemFallback,
    execPath: options.execPath,
    daemonRuntimeDir: options.daemonRuntimeDir,
    isDaemonRuntimeRoot: options.isDaemonRuntimeRoot,
  });

  if (plan.authoritative) {
    const explicitSpec = safeString(options.binaryPath) ?? safeString(env.OPENCODE_BIN);
    if (!explicitSpec) return null;
    if (isTargetAbsolute(platform, explicitSpec) || explicitSpec.includes('/') || explicitSpec.includes('\\')) {
      return resolveCandidateFile(explicitSpec, env, platform);
    }
    const pathVar = env.PATH ?? env.Path ?? '';
    const pathDirs = pathVar.split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
    return resolveCommandInDirs(explicitSpec, pathDirs, env, platform);
  }

  for (const candidate of plan.pathCandidates) {
    if (isExecutableFile(candidate, platform)) return resolve(candidate);
  }

  if (platform === 'win32' && !options.env && !options.platform) {
    const winResolved = resolveBinaryOnWindows('opencode');
    if (isAbsolute(winResolved) && isExecutableFile(winResolved, platform)) {
      return resolve(winResolved);
    }
  }

  const candidateResolver = options.resolveCandidate ?? resolveCandidateFile;
  for (const candidate of plan.fallbackCandidates) {
    const found = candidateResolver(candidate, env, platform);
    if (found) return found;
  }
  return null;
}

export async function resolveOpenCodeCliAsyncForSdk(options: {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execPath?: string;
  daemonRuntimeDir?: string;
  isDaemonRuntimeRoot?: (dirPath: string) => boolean;
  isElevated?: boolean;
  includeSystemFallback?: boolean;
  isExecutableFile: (filePath: string) => Promise<boolean>;
}): Promise<string | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = safeString(options.homeDir)
    ?? safeString(platform === 'win32' ? (env.USERPROFILE ?? env.HOME) : env.HOME)
    ?? '';
  const elevated = await resolveOpenCodeCallerElevatedAsync(platform, {
    env,
    ...(options.isElevated !== undefined ? { isElevated: options.isElevated } : {}),
  });
  const allowHomeFallback = Boolean(home && home.trim()) && (!elevated || (platform !== 'win32' && home === '/root'));
  const plan = buildOpenCodeSdkCliCandidatePlan({
    binaryPath: options.binaryPath,
    env,
    platform,
    homeDir: home,
    allowHomeFallback,
    allowEnvRuntimeOverride: !elevated,
    includeSystemFallback: options.includeSystemFallback,
    execPath: options.execPath,
    daemonRuntimeDir: options.daemonRuntimeDir,
    isDaemonRuntimeRoot: options.isDaemonRuntimeRoot,
  });

  for (const candidate of [...plan.pathCandidates, ...plan.fallbackCandidates]) {
    if (await options.isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolveOpenCodeCliLaunchPlan(options: {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execPath?: string;
  daemonRuntimeDir?: string;
  isDaemonRuntimeRoot?: (dirPath: string) => boolean;
  isElevated?: boolean;
  nodeExecutable?: string;
  includeSystemFallback?: boolean;
  resolveCandidate?: (candidate: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
} = {}): OpenCodeCliLaunchPlan | null {
  const resolved = resolveOpenCodeCliBinary(options);
  if (!resolved) return null;
  return buildOpenCodeCliLaunchPlan(resolved, {
    platform: options.platform,
    nodeExecutable: options.nodeExecutable,
    env: options.env,
  });
}

export function classifyOpenCodeVersion(rawOutput: string): {
  version: string;
  major: number;
  family: OpenCodeCliFamily;
} | null {
  const match = rawOutput.match(/(?:^|[^\d.])v?(\d+)\.(\d+)\.(\d+(?:[-+][^\s]+)?)/i);
  if (!match) return null;
  const major = Number(match[1]);
  if (!Number.isInteger(major) || major < 0) return null;
  const version = `${match[1]}.${match[2]}.${match[3]}`;
  return {
    version,
    major,
    family: major >= 2 ? 'v2' : 'v1',
  };
}

export async function probeOpenCodeCli(
  target: string | OpenCodeCliLaunchPlan,
  options: {
    timeoutMs?: number;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    execProbe?: (executable: string, args: string[], timeoutMs: number, launchPlan: OpenCodeCliLaunchPlan) => Promise<string>;
  } = {},
): Promise<OpenCodeCliProbeResult | null> {
  const launchPlan = typeof target === 'string'
    ? buildOpenCodeCliLaunchPlan(target, { platform: options.platform, env: options.env })
    : target;

  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(launchPlan.resolvedPath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const launchKey = JSON.stringify([launchPlan.executable, launchPlan.prependArgs, Boolean(launchPlan.windowsVerbatimArguments)]);
  const cached = probeCache.get(launchPlan.resolvedPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.launchKey === launchKey) {
    return cached.result;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;
  const cmd = buildOpenCodeCliCommand(launchPlan, ['--version']);
  try {
    const rawOutput = options.execProbe
      ? await options.execProbe(cmd.executable, cmd.args, timeoutMs, launchPlan)
      : await (async () => {
          const { stdout, stderr } = await execFileOffMain(cmd.executable, cmd.args, {
            timeout: timeoutMs,
            signal: options.signal,
            windowsHide: true,
            ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          });
          return `${stdout ?? ''}\n${stderr ?? ''}`;
        })();
    const classified = classifyOpenCodeVersion(rawOutput);
    if (!classified) return null;
    const result: OpenCodeCliProbeResult = {
      binaryPath: launchPlan.resolvedPath,
      launchPlan,
      ...classified,
    };
    probeCache.set(launchPlan.resolvedPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      launchKey,
      result,
    });
    return result;
  } catch (error) {
    logger.warn({ provider: 'opencode-sdk', binaryPath: launchPlan.resolvedPath, error }, 'OpenCode CLI --version probe failed');
    return null;
  }
}

export type OpenCodeTransportPolicyDecision =
  | { kind: 'embedded'; reason: 'explicit-embedded' | 'database-path' }
  | { kind: 'cli_search'; cliForced: boolean; explicitBinary?: string; explicitTransport?: string }
  | { kind: 'invalid_config'; message: string };

export function evaluateOpenCodeTransportPolicy(options: {
  config?: ProviderConfig;
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  resolvePackageRoot?: (specifier: string, packageName?: string) => string | null;
} = {}): OpenCodeTransportPolicyDecision {
  const env = options.env ?? process.env;
  const explicitTransport = (
    safeString(options.config?.transport) ?? safeString(env.IMCODES_OPENCODE_TRANSPORT)
  )?.toLowerCase();

  if (explicitTransport === 'embedded') {
    return { kind: 'embedded', reason: 'explicit-embedded' };
  }
  const databasePath = safeString(options.config?.databasePath) ?? safeString(env.IMCODES_OPENCODE_DB_PATH);
  const embeddedSupported = isEmbeddedOpenCodeRuntimeSupported({
    nodeVersion: options.nodeVersion,
    resolvePackageRoot: options.resolvePackageRoot,
  });
  if (databasePath && (!explicitTransport || explicitTransport === 'auto') && embeddedSupported) {
    return { kind: 'embedded', reason: 'database-path' };
  }
  if (
    explicitTransport
    && explicitTransport !== 'auto'
    && explicitTransport !== 'cli'
    && explicitTransport !== OPENCODE_TRANSPORT_MODES.V1_CLI
    && explicitTransport !== OPENCODE_TRANSPORT_MODES.V2_CLI
  ) {
    return { kind: 'invalid_config', message: `Unsupported OpenCode transport setting: ${explicitTransport}` };
  }

  const explicitBinary = safeString(options.config?.binaryPath) ?? safeString(env.OPENCODE_BIN);
  const cliForced = Boolean(
    explicitBinary
    || explicitTransport === 'cli'
    || explicitTransport === OPENCODE_TRANSPORT_MODES.V1_CLI
    || explicitTransport === OPENCODE_TRANSPORT_MODES.V2_CLI,
  );
  return {
    kind: 'cli_search',
    cliForced,
    ...(explicitBinary ? { explicitBinary } : {}),
    ...(explicitTransport ? { explicitTransport } : {}),
  };
}

export async function resolveOpenCodeCliLaunchPlanAsync(
  options: Parameters<typeof resolveOpenCodeCliLaunchPlan>[0] = {},
): Promise<OpenCodeCliLaunchPlan | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const elevated = options.isElevated !== undefined || platform === process.platform
    ? await resolveOpenCodeCallerElevatedAsync(platform, {
        env,
        ...(options.isElevated !== undefined ? { isElevated: options.isElevated } : {}),
      })
    : false;
  return resolveOpenCodeCliLaunchPlan({
    ...options,
    env,
    platform,
    isElevated: elevated,
  });
}

export async function resolveOpenCodeTransport(options: {
  hookOverridden: boolean;
  config?: ProviderConfig;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  execPath?: string;
  daemonRuntimeDir?: string;
  isDaemonRuntimeRoot?: (dirPath: string) => boolean;
  isElevated?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  execProbe?: NonNullable<Parameters<typeof probeOpenCodeCli>[1]>['execProbe'];
  includeSystemFallback?: boolean;
  nodeVersion?: string;
  resolvePackageRoot?: (specifier: string, packageName?: string) => string | null;
}): Promise<OpenCodeTransportResolution> {
  if (options.hookOverridden) {
    return { mode: OPENCODE_TRANSPORT_MODES.HOOK_OVERRIDE, reason: 'runtime-hook-override' };
  }
  const env = options.env ?? process.env;
  const policy = evaluateOpenCodeTransportPolicy({
    config: options.config,
    env,
    nodeVersion: options.nodeVersion,
    resolvePackageRoot: options.resolvePackageRoot,
  });
  if (policy.kind === 'embedded') {
    return { mode: OPENCODE_TRANSPORT_MODES.EMBEDDED, reason: policy.reason };
  }
  if (policy.kind === 'invalid_config') {
    throw configError(policy.message);
  }
  const { explicitBinary, explicitTransport, cliForced } = policy;

  const launchPlan = await resolveOpenCodeCliLaunchPlanAsync({
    binaryPath: safeString(options.config?.binaryPath),
    env,
    platform: options.platform,
    homeDir: options.homeDir,
    execPath: options.execPath,
    daemonRuntimeDir: options.daemonRuntimeDir,
    isDaemonRuntimeRoot: options.isDaemonRuntimeRoot,
    isElevated: options.isElevated,
    includeSystemFallback: options.includeSystemFallback,
  });
  if (!launchPlan) {
    if (cliForced) {
      throw configError(
        explicitBinary
          ? `Configured OpenCode CLI binary was not found or is not executable: ${explicitBinary}`
          : 'OpenCode CLI transport was requested, but no opencode CLI executable was found.',
      );
    }
    return { mode: OPENCODE_TRANSPORT_MODES.EMBEDDED, reason: 'cli-not-found' };
  }

  const probed = await probeOpenCodeCli(launchPlan, {
    timeoutMs: options.timeoutMs,
    platform: options.platform,
    env,
    signal: options.signal,
    execProbe: options.execProbe,
  });
  if (!probed) {
    if (cliForced) {
      throw configError(`OpenCode CLI --version probe failed for ${launchPlan.resolvedPath}`);
    }
    return { mode: OPENCODE_TRANSPORT_MODES.EMBEDDED, reason: 'cli-probe-failed' };
  }

  if (explicitTransport === OPENCODE_TRANSPORT_MODES.V1_CLI && probed.family !== 'v1') {
    throw configError(`Requested OpenCode v1-cli transport, but ${probed.binaryPath} reported v${probed.version}`);
  }
  if (explicitTransport === OPENCODE_TRANSPORT_MODES.V2_CLI && probed.family !== 'v2') {
    throw configError(`Requested OpenCode v2-cli transport, but ${probed.binaryPath} reported v${probed.version}`);
  }

  return probed.family === 'v2'
    ? { mode: OPENCODE_TRANSPORT_MODES.V2_CLI, cli: probed }
    : { mode: OPENCODE_TRANSPORT_MODES.V1_CLI, cli: probed };
}

function buildSanitizedCliConfig(rawConfig: Record<string, unknown> | undefined): string | undefined {
  if (!rawConfig) return undefined;
  const filtered = Object.fromEntries(
    Object.entries(rawConfig).filter(([key]) => key !== 'mcp' && key !== 'permissions'),
  );
  if (Object.keys(filtered).length === 0) return undefined;
  return JSON.stringify({ $schema: 'https://opencode.ai/config.json', ...filtered });
}

function canonicalMcpIdentityKey(mcpServers: Record<string, OpenCodeMcpServerSpec> | undefined): string {
  if (!mcpServers || Object.keys(mcpServers).length === 0) return 'base';
  const sorted = Object.keys(mcpServers).sort().map((name) => {
    const spec = mcpServers[name]!;
    const sortedEnv = Object.keys(spec.environment ?? {}).sort().map((k) => [k, spec.environment[k]]);
    return [name, spec.type, spec.command, spec.disabled, sortedEnv];
  });
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 16);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms);
    timer.unref?.();
  });
}

function createBoundedOperationSignal(
  parentSignal: AbortSignal,
  deadlineMs: number,
  timeoutMessage: string,
): { signal: AbortSignal; cleanup: () => void; errorForAbort: () => Error } {
  const controller = new AbortController();
  let timedOut = false;
  const remaining = Math.max(0, deadlineMs - Date.now());
  const onParentAbort = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = remaining <= 0
    ? (() => {
        timedOut = true;
        controller.abort();
        return null;
      })()
    : (() => {
        const t = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, remaining);
        t.unref?.();
        return t;
      })();

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
    errorForAbort: () => {
      if (parentSignal.aborted) {
        const err = new Error('OpenCode startup aborted');
        err.name = 'AbortError';
        return err;
      }
      if (timedOut) {
        return new Error(timeoutMessage);
      }
      const err = new Error('OpenCode startup aborted');
      err.name = 'AbortError';
      return err;
    },
  };
}

function adaptOpenCodeV2PromiseClient(
  rawClient: Awaited<ReturnType<typeof import('@opencode/client/promise')['OpenCode']['make']>>,
): OpenCodeClientLike {
  const base = rawClient as unknown as Record<string, unknown>;
  return {
    ...(base as unknown as OpenCodeClientLike),
    sessions: {
      create: rawClient.session.create as unknown as OpenCodeClientLike['sessions']['create'],
      get: rawClient.session.get as unknown as OpenCodeClientLike['sessions']['get'],
      prompt: rawClient.session.prompt as unknown as OpenCodeClientLike['sessions']['prompt'],
    },
    model: {
      list: rawClient.model.list as unknown as OpenCodeClientLike['model']['list'],
      default: rawClient.model.default as unknown as OpenCodeClientLike['model']['default'],
    },
    provider: {
      list: rawClient.provider.list as unknown as OpenCodeClientLike['provider']['list'],
    },
    events: {
      subscribe: (_options, requestOptions) => rawClient.event.subscribe(
        requestOptions?.signal ? { signal: requestOptions.signal } : undefined,
      ) as unknown as ReturnType<OpenCodeClientLike['events']['subscribe']>,
    },
  };
}

interface SharedV2CliHostEntry {
  key: string;
  url: string;
  password: string;
  child: ChildProcess;
  processResource: AgentProcessResource;
  client: OpenCodeClientLike;
  rawClient: Awaited<ReturnType<typeof import('@opencode/client/promise')['OpenCode']['make']>>;
  sessionMcpBindings: Map<string, { directory: string; servers: Map<string, string> }>;
  mcpLock: Promise<void>;
  eventConsumers: Map<symbol, {
    listener: (event: Record<string, any>) => void;
    onError: (error: unknown) => void;
  }>;
  eventAbort: AbortController | null;
  eventLoop: Promise<void> | null;
  eventStartPromise: Promise<void> | null;
  refCount: number;
  closed: boolean;
  closePromise: Promise<void> | null;
}

const sharedV2CliHosts = new Map<string, SharedV2CliHostEntry>();
const sharedV2CliLocks = new Map<string, Promise<void>>();

async function withSharedV2CliLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = sharedV2CliLocks.get(key) ?? Promise.resolve();
  let releaseLock!: () => void;
  const gate = new Promise<void>((resolveLock) => {
    releaseLock = resolveLock;
  });
  const chained = prev.catch(() => {}).then(() => gate);
  sharedV2CliLocks.set(key, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    releaseLock();
    if (sharedV2CliLocks.get(key) === chained) {
      sharedV2CliLocks.delete(key);
    }
  }
}

/**
 * Terminate a CLI child tree and wait for physical child termination ('exit' / 'close'
 * or non-null exitCode/signalCode) within `timeoutMs`, instead of treating killProcessTree's
 * SIGKILL dispatch return as termination proof.
 */
export async function stopChildProcessAndWait(
  child: ChildProcess,
  processResource: AgentProcessResource,
  timeoutMs = 2_000,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    await processResource.release().catch(() => {});
    return;
  }
  await new Promise<void>((resolveStop, rejectStop) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      child.removeListener('close', onExit);
    };
    const onExit = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveStop();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectStop(new Error(`Timed out waiting for OpenCode CLI child process exit after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
    child.once('close', onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit();
      return;
    }
    void killProcessTree(child).catch((err) => {
      if (settled) return;
      if (child.exitCode !== null || child.signalCode !== null) {
        onExit();
        return;
      }
      settled = true;
      cleanup();
      rejectStop(err instanceof Error ? err : new Error(String(err)));
    });
  });
  await processResource.release().catch(() => {});
}

export async function stopOpenCodeServerAndWait(
  server: {
    close(): Promise<void> | void;
    stopAndWait?(timeoutMs?: number): Promise<void> | void;
    child?: {
      exitCode?: number | null;
      signalCode?: string | null;
      once?: (ev: string, cb: () => void) => void;
      removeListener?: (ev: string, cb: () => void) => void;
    };
  },
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const raceTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
    new Promise<T>((resolveOp, rejectOp) => {
      timer = setTimeout(() => {
        rejectOp(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      promise.then(
        (v) => {
          if (timer) clearTimeout(timer);
          resolveOp(v);
        },
        (e) => {
          if (timer) clearTimeout(timer);
          rejectOp(e);
        },
      );
    });

  if (typeof server.stopAndWait === 'function') {
    await raceTimeout(Promise.resolve(server.stopAndWait(timeoutMs)), 'OpenCode exclusive child stop');
    return;
  }
  const child = server.child;
  const childOnce = child?.once?.bind(child);
  if (child && childOnce) {
    const waitChild = new Promise<void>((resolveChild) => {
      if (child.exitCode != null || child.signalCode != null) {
        resolveChild();
        return;
      }
      const onExit = () => {
        child.removeListener?.('exit', onExit);
        child.removeListener?.('close', onExit);
        resolveChild();
      };
      childOnce('exit', onExit);
      childOnce('close', onExit);
    });
    await raceTimeout(Promise.all([Promise.resolve(server.close()), waitChild]).then(() => undefined), 'OpenCode exclusive child exit');
    return;
  }
  await raceTimeout(Promise.resolve(server.close()), 'OpenCode exclusive server close');
}

async function terminateCliChild(child: ChildProcess, processResource: AgentProcessResource): Promise<void> {
  await killProcessTree(child).catch(() => {});
  await processResource.release().catch(() => {});
}

async function spawnV2ServeProcess(options: {
  launchPlan: OpenCodeCliLaunchPlan;
  hostname: string;
  port: number;
  deadlineMs: number;
  signal: AbortSignal;
  configJson?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  url: string;
  password: string;
  child: ChildProcess;
  processResource: AgentProcessResource;
}> {
  if (!isLoopbackHostname(options.hostname)) {
    throw new Error(`OpenCode CLI serve refused non-loopback hostname: ${options.hostname}`);
  }
  const remaining = Math.max(0, options.deadlineMs - Date.now());
  if (options.signal.aborted) {
    const abortErr = new Error('OpenCode CLI v2 startup aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  if (remaining <= 0) {
    throw new Error('Timed out waiting for OpenCode CLI v2 serve');
  }

  const password = randomBytes(24).toString('base64url');
  const spawnEnv: NodeJS.ProcessEnv = {
    ...(options.env ? envWithoutAmbientHookCredential(options.env) : envWithoutAmbientHookCredential(process.env)),
    OPENCODE_SERVER_USERNAME,
    OPENCODE_SERVER_PASSWORD: password,
    ...(options.configJson ? { OPENCODE_CONFIG_CONTENT: options.configJson } : {}),
  };

  const cmd = buildOpenCodeCliCommand(options.launchPlan, [
    'serve',
    '--hostname',
    options.hostname,
    '--port',
    String(options.port),
  ]);
  const child = spawnWithLinuxOomProtection(
    cmd.executable,
    cmd.args,
    {
      env: spawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    },
  );
  const processResource = bindSharedProviderProcessResource('opencode-sdk', child);

  const serverUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    let settled = false;
    let output = '';
    const cleanupListeners = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onChunk);
      child.stderr?.off('data', onChunk);
      child.off('exit', onExit);
      child.off('error', onError);
      options.signal.removeEventListener('abort', onAbort);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      void terminateCliChild(child, processResource).finally(() => {
        rejectUrl(err);
      });
    };
    const onAbort = () => {
      const abortErr = new Error('OpenCode CLI v2 startup aborted');
      abortErr.name = 'AbortError';
      fail(abortErr);
    };
    const onError = (err: Error) => {
      const secrets = [password, ...extractOpenCodePresetSecrets(options.env)];
      fail(new Error(redactSecretText(`OpenCode CLI v2 failed to start: ${err.message}`, secrets)));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const secrets = [password, ...extractOpenCodePresetSecrets(options.env)];
      const tail = redactSecretText(output.trim().slice(-400), secrets);
      fail(new Error(`OpenCode CLI v2 exited before ready (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`));
    };
    const onChunk = (chunk: Buffer | string) => {
      output += chunk.toString();
      if (output.length > 16_384) output = output.slice(-8_192);
      const match = output.match(/listening on (https?:\/\/[^\s]+)/i)
        ?? output.match(/(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+)/i);
      if (!match) return;
      const candidate = match[1]!;
      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        return;
      }
      if (!isLoopbackHostname(parsed.hostname)) {
        fail(new Error(`OpenCode CLI v2 server bound to non-loopback host: ${parsed.hostname}`));
        return;
      }
      settled = true;
      cleanupListeners();
      resolveUrl(parsed.origin);
    };

    if (options.signal.aborted) {
      onAbort();
      return;
    }
    const timer = setTimeout(() => {
      const secrets = [password, ...extractOpenCodePresetSecrets(options.env)];
      const tail = redactSecretText(output.trim().slice(-400), secrets);
      fail(new Error(`Timed out waiting for OpenCode CLI v2 serve (${remaining}ms)${tail ? `: ${tail}` : ''}`));
    }, remaining);
    timer.unref?.();

    options.signal.addEventListener('abort', onAbort, { once: true });
    gateChildStream(child.stdout)?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.once('error', onError);
    child.once('exit', onExit);
  });

  return { url: serverUrl, password, child, processResource };
}

export async function startOpenCodeV2CliHost(
  options: OpenCodeSdkStartOptions & {
    binaryPath: string;
    launchPlan?: OpenCodeCliLaunchPlan;
    env?: NodeJS.ProcessEnv;
  },
): Promise<OpenCodeSdkRuntimeStartResult> {
  if (options.signal.aborted) {
    const abortErr = new Error('OpenCode startup aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const launchPlan = options.launchPlan ?? buildOpenCodeCliLaunchPlan(options.binaryPath);
  const mcpIdentityKey = canonicalMcpIdentityKey(options.mcpServers);
  const presetSuffix = options.presetIdentityKey?.trim() ? `:${options.presetIdentityKey.trim()}` : '';
  const hostKey = `v2-cli:${launchPlan.resolvedPath}:${options.hostGroupKey?.trim() || 'default'}:${mcpIdentityKey}${presetSuffix}`;
  const configJson = buildSanitizedCliConfig(options.config);
  const timeout = options.timeout || 10_000;
  const deadlineMs = Date.now() + timeout;

  const entry = await withSharedV2CliLock(hostKey, async () => {
    if (options.signal.aborted) {
      const abortErr = new Error('OpenCode startup aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const existing = sharedV2CliHosts.get(hostKey);
    if (existing) {
      if (existing.closePromise) {
        await existing.closePromise.catch(() => {});
        if (sharedV2CliHosts.get(hostKey) === existing) {
          sharedV2CliHosts.delete(hostKey);
        }
      } else if (!existing.closed && existing.child.exitCode === null && existing.child.signalCode === null) {
        existing.refCount += 1;
        return existing;
      } else {
        sharedV2CliHosts.delete(hostKey);
      }
    }

    const spawned = await spawnV2ServeProcess({
      launchPlan,
      hostname: options.hostname || LOOPBACK_HOST,
      port: options.port || 0,
      deadlineMs,
      signal: options.signal,
      configJson,
      env: options.env,
    });

    const { OpenCode } = await import('@opencode/client/promise');
    const authHeader = `Basic ${Buffer.from(`${OPENCODE_SERVER_USERNAME}:${spawned.password}`).toString('base64')}`;
    const rawClient = OpenCode.make({
      baseUrl: spawned.url,
      headers: { Authorization: authHeader },
    });

    const infoOp = createBoundedOperationSignal(
      options.signal,
      deadlineMs,
      `Timed out waiting for OpenCode CLI v2 server.info (${timeout}ms)`,
    );
    try {
      const info = await rawClient.server.info({ signal: infoOp.signal });
      if (infoOp.signal.aborted) throw infoOp.errorForAbort();
      if (info && Array.isArray(info.urls) && info.urls.length > 0) {
        for (const u of info.urls) {
          const parsed = new URL(u);
          if (!isLoopbackHostname(parsed.hostname)) {
            throw new Error(`OpenCode CLI v2 reported non-loopback URL: ${parsed.hostname}`);
          }
        }
      }
    } catch (error) {
      await terminateCliChild(spawned.child, spawned.processResource);
      if (infoOp.signal.aborted) throw infoOp.errorForAbort();
      const msg = redactSecretText(error instanceof Error ? error.message : String(error), [spawned.password]);
      throw new Error(`OpenCode CLI v2 server health verification failed: ${msg}`);
    } finally {
      infoOp.cleanup();
    }

    const client = adaptOpenCodeV2PromiseClient(rawClient);
    const created: SharedV2CliHostEntry = {
      key: hostKey,
      url: spawned.url,
      password: spawned.password,
      child: spawned.child,
      processResource: spawned.processResource,
      client,
      rawClient,
      sessionMcpBindings: new Map(),
      mcpLock: Promise.resolve(),
      eventConsumers: new Map(),
      eventAbort: null,
      eventLoop: null,
      eventStartPromise: null,
      refCount: 1,
      closed: false,
      closePromise: null,
    };

    spawned.child.once('exit', (code, signal) => {
      if (created.closed || created.closePromise) return;
      created.closed = true;
      if (sharedV2CliHosts.get(hostKey) === created) {
        sharedV2CliHosts.delete(hostKey);
      }
      created.eventAbort?.abort();
      const err = new Error(`OpenCode CLI v2 server exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      for (const consumer of [...created.eventConsumers.values()]) {
        try {
          consumer.onError(err);
        } catch {
          // ignore consumer failure during teardown
        }
      }
      created.eventConsumers.clear();
    });

    sharedV2CliHosts.set(hostKey, created);
    return created;
  });

  const stopHostEvents = async (): Promise<void> => {
    const pendingStart = entry.eventStartPromise;
    const abort = entry.eventAbort;
    const loop = entry.eventLoop;
    entry.eventStartPromise = null;
    entry.eventAbort = null;
    entry.eventLoop = null;
    abort?.abort();
    if (pendingStart) await pendingStart.catch(() => {});
    if (loop) await loop.catch(() => {});
  };

  const ensureHostEventLoop = async (): Promise<void> => {
    if (entry.closed) throw new Error('OpenCode CLI v2 server is closed');
    if (entry.eventLoop && entry.eventAbort && !entry.eventAbort.signal.aborted) return;
    if (entry.eventStartPromise) {
      await entry.eventStartPromise;
      return;
    }
    const eventAbort = new AbortController();
    entry.eventAbort = eventAbort;
    const startPromise = (async () => {
      const subscription = await entry.client.events.subscribe({}, { signal: eventAbort.signal });
      if (eventAbort.signal.aborted || entry.eventConsumers.size === 0) {
        const earlyStream = 'stream' in subscription ? subscription.stream : subscription;
        void earlyStream[Symbol.asyncIterator]().return?.().catch(() => {});
        return;
      }
      const stream = 'stream' in subscription ? subscription.stream : subscription;
      entry.eventLoop = (async () => {
        const iterator = stream[Symbol.asyncIterator]();
        let abortListener: (() => void) | null = null;
        try {
          const abortPromise = new Promise<{ aborted: true }>((resolveAbort) => {
            if (eventAbort.signal.aborted) {
              resolveAbort({ aborted: true });
              return;
            }
            abortListener = () => {
              void iterator.return?.().catch(() => {});
              resolveAbort({ aborted: true });
            };
            eventAbort.signal.addEventListener('abort', abortListener, { once: true });
          });

          while (!eventAbort.signal.aborted) {
            const step = await Promise.race([
              iterator.next().then((result: IteratorResult<Record<string, any>>) => ({ aborted: false as const, result })),
              abortPromise,
            ]);
            if (step.aborted || eventAbort.signal.aborted) return;
            if (step.result.done) {
              throw new Error('OpenCode CLI v2 event stream ended');
            }
            for (const consumer of [...entry.eventConsumers.values()]) {
              try {
                consumer.listener(step.result.value);
              } catch (listenerError) {
                logger.warn({ provider: 'opencode-sdk', error: listenerError }, 'OpenCode event consumer listener threw');
              }
            }
          }
        } catch (error) {
          if (eventAbort.signal.aborted) return;
          const redacted = new Error(redactSecretText(error instanceof Error ? error.message : String(error), [entry.password]));
          for (const consumer of [...entry.eventConsumers.values()]) {
            consumer.onError(redacted);
          }
        } finally {
          if (abortListener) eventAbort.signal.removeEventListener('abort', abortListener);
          if (eventAbort.signal.aborted) {
            void iterator.return?.().catch(() => {});
          }
          if (entry.eventAbort === eventAbort) {
            entry.eventAbort = null;
            entry.eventLoop = null;
          }
          if (!eventAbort.signal.aborted && !entry.closed && !entry.closePromise && entry.eventConsumers.size > 0) {
            void ensureHostEventLoop().catch((recoverError) => {
              logger.debug({ provider: 'opencode-sdk', error: recoverError }, 'OpenCode CLI v2 event feed reconnect deferred');
            });
          }
        }
      })();
    })().catch((error) => {
      if (entry.eventAbort === eventAbort) {
        entry.eventAbort = null;
        entry.eventLoop = null;
      }
      throw new Error(redactSecretText(error instanceof Error ? error.message : String(error), [entry.password]));
    }).finally(() => {
      if (entry.eventStartPromise === startPromise) {
        entry.eventStartPromise = null;
      }
    });
    entry.eventStartPromise = startPromise;
    await startPromise;
  };

  const subscribeEvents: NonNullable<OpenCodeSdkRuntimeStartResult['subscribeEvents']> = async (
    consumerId,
    listener,
    onError,
  ) => {
    entry.eventConsumers.set(consumerId, { listener, onError });
    try {
      await ensureHostEventLoop();
    } catch (error) {
      entry.eventConsumers.delete(consumerId);
      if (entry.eventConsumers.size === 0) await stopHostEvents();
      throw error;
    }
    return async () => {
      entry.eventConsumers.delete(consumerId);
      if (entry.eventConsumers.size === 0) {
        await stopHostEvents();
      }
    };
  };

  const withMcpLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = entry.mcpLock;
    let release!: () => void;
    entry.mcpLock = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const bindSessionMcp: NonNullable<OpenCodeSdkRuntimeStartResult['bindSessionMcp']> = async (
    providerSessionId,
    directory,
    mcpServers,
  ) => {
    await withMcpLock(async () => {
      if (entry.closed) return;
      const dirKey = resolve(directory);
      const prevBinding = entry.sessionMcpBindings.get(providerSessionId);
      const nextServers = new Map<string, string>();
      for (const [server, serverConfig] of Object.entries(mcpServers)) {
        const signature = JSON.stringify(serverConfig);
        nextServers.set(server, signature);
        const alreadySame = prevBinding?.directory === dirKey && prevBinding.servers.get(server) === signature;
        if (!alreadySame && entry.rawClient.experimental?.mcp?.add) {
          await entry.rawClient.experimental.mcp.add({
            server,
            location: { directory: dirKey },
            config: { ...serverConfig },
          });
          if (typeof entry.rawClient.experimental.mcp.connect === 'function') {
            await entry.rawClient.experimental.mcp.connect({
              server,
              location: { directory: dirKey },
            }).catch(() => {});
          }
        }
      }
      if (prevBinding) {
        for (const oldServer of prevBinding.servers.keys()) {
          if (prevBinding.directory === dirKey && nextServers.has(oldServer)) continue;
          const stillUsedElsewhere = [...entry.sessionMcpBindings.entries()].some(
            ([sid, b]) => sid !== providerSessionId && b.directory === prevBinding.directory && b.servers.has(oldServer),
          );
          if (!stillUsedElsewhere && entry.rawClient.experimental?.mcp?.remove) {
            await entry.rawClient.experimental.mcp.remove({
              server: oldServer,
              location: { directory: prevBinding.directory },
            }).catch(() => {});
          }
        }
      }
      entry.sessionMcpBindings.set(providerSessionId, { directory: dirKey, servers: nextServers });
    });
  };

  const unbindSessionMcp: NonNullable<OpenCodeSdkRuntimeStartResult['unbindSessionMcp']> = async (
    providerSessionId,
  ) => {
    await withMcpLock(async () => {
      const existing = entry.sessionMcpBindings.get(providerSessionId);
      if (!existing) return;
      entry.sessionMcpBindings.delete(providerSessionId);
      if (entry.closed) return;
      for (const server of existing.servers.keys()) {
        const stillUsed = [...entry.sessionMcpBindings.values()].some(
          (b) => b.directory === existing.directory && b.servers.has(server),
        );
        if (!stillUsed && entry.rawClient.experimental?.mcp?.remove) {
          await entry.rawClient.experimental.mcp.remove({
            server,
            location: { directory: existing.directory },
          }).catch(() => {});
        }
      }
    });
  };

  let releasePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (releasePromise) return releasePromise;
    releasePromise = withSharedV2CliLock(hostKey, async () => {
      if (entry.closePromise) {
        await entry.closePromise.catch(() => {});
        return;
      }
      entry.refCount = Math.max(0, entry.refCount - 1);
      if (entry.refCount > 0 || entry.closed) return;
      entry.closed = true;
      const closing = (async () => {
        entry.eventConsumers.clear();
        entry.sessionMcpBindings.clear();
        await stopHostEvents();
        await terminateCliChild(entry.child, entry.processResource);
      })().finally(() => {
        if (sharedV2CliHosts.get(hostKey) === entry) {
          sharedV2CliHosts.delete(hostKey);
        }
      });
      entry.closePromise = closing;
      await closing;
    });
    return releasePromise;
  };

  let stopAndWaitPromise: Promise<void> | null = null;
  const stopAndWait = (stopTimeoutMs = 2_000): Promise<void> => {
    if (stopAndWaitPromise) return stopAndWaitPromise;
    const task = withSharedV2CliLock(hostKey, async () => {
      if (releasePromise) {
        if (entry.closePromise) {
          await entry.closePromise;
        }
        if (entry.refCount > 0 && !entry.closed) {
          throw new Error('Cannot stop shared OpenCode v2 CLI host while other routes hold active references');
        }
        if (entry.child.exitCode === null && entry.child.signalCode === null) {
          await stopChildProcessAndWait(entry.child, entry.processResource, stopTimeoutMs);
        }
        return;
      }
      if (entry.closed) {
        if (entry.closePromise) {
          await entry.closePromise;
        }
        if (entry.child.exitCode === null && entry.child.signalCode === null) {
          await stopChildProcessAndWait(entry.child, entry.processResource, stopTimeoutMs);
        }
        return;
      }
      if (entry.refCount > 1) {
        throw new Error('Cannot stop shared OpenCode v2 CLI host while other routes hold active references');
      }
      entry.refCount = 0;
      entry.closed = true;
      const stopping = (async () => {
        entry.eventConsumers.clear();
        entry.sessionMcpBindings.clear();
        await stopHostEvents();
        await stopChildProcessAndWait(entry.child, entry.processResource, stopTimeoutMs);
      })().finally(() => {
        if (sharedV2CliHosts.get(hostKey) === entry) {
          sharedV2CliHosts.delete(hostKey);
        }
      });
      entry.closePromise = stopping;
      await stopping;
    }).catch((err) => {
      if (stopAndWaitPromise === task) stopAndWaitPromise = null;
      throw err;
    });
    stopAndWaitPromise = task;
    return task;
  };

  if (options.signal.aborted) {
    await close();
    const abortErr = new Error('OpenCode startup aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  options.signal.addEventListener('abort', () => {
    void close();
  }, { once: true });

  if (options.warmupCatalog && Date.now() < deadlineMs) {
    const warmupLocation = { directory: safeString(options.directory) ?? process.cwd() };
    while (Date.now() < deadlineMs && !options.signal.aborted) {
      const op = createBoundedOperationSignal(
        options.signal,
        deadlineMs,
        `Timed out waiting for OpenCode CLI v2 catalog warmup (${timeout}ms)`,
      );
      try {
        const [providersRes, modelsRes] = await Promise.all([
          entry.rawClient.provider.list({ location: warmupLocation }, { signal: op.signal }),
          entry.rawClient.model.list({ location: warmupLocation }, { signal: op.signal }),
        ]);
        if (op.signal.aborted) throw op.errorForAbort();
        if ((providersRes?.data?.length ?? 0) > 0 && (modelsRes?.data?.length ?? 0) > 0) break;
      } catch (err) {
        if (op.signal.aborted) {
          op.cleanup();
          await close();
          throw op.errorForAbort();
        }
        op.cleanup();
        break;
      }
      op.cleanup();
      if (Date.now() >= deadlineMs || options.signal.aborted) break;
      await sleep(Math.min(PLUGIN_WARMUP_POLL_MS, Math.max(0, deadlineMs - Date.now())));
    }
    if (options.signal.aborted) {
      await close();
      const abortErr = new Error('OpenCode startup aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
  }

  return {
    client: entry.client,
    server: { url: entry.url, close, stopAndWait },
    subscribeEvents,
    ensureEvents: ensureHostEventLoop,
    bindSessionMcp,
    unbindSessionMcp,
  };
}

function collectErrorExplicitProvider(error: unknown): string | undefined {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  for (let depth = 0; pending.length > 0 && depth < 8; depth++) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const rec = current as Record<string, unknown>;
    const providerId = safeString(rec.providerID ?? rec.providerId);
    if (providerId) return providerId.toLowerCase();
    if (rec.data !== undefined) pending.push(rec.data);
    if (rec.metadata !== undefined) pending.push(rec.metadata);
    if (rec.error !== undefined) pending.push(rec.error);
    if (rec.cause !== undefined) pending.push(rec.cause);
  }
  return undefined;
}

function collectErrorCode(error: unknown): string | undefined {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  for (let depth = 0; pending.length > 0 && depth < 8; depth++) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const rec = current as Record<string, unknown>;
    const code = safeString(rec.code);
    if (code) return code.toLowerCase();
    if (rec.data !== undefined) pending.push(rec.data);
    if (rec.error !== undefined) pending.push(rec.error);
    if (rec.cause !== undefined) pending.push(rec.cause);
  }
  return undefined;
}

function collectErrorStatus(error: unknown): number | undefined {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  for (let depth = 0; pending.length > 0 && depth < 8; depth++) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const rec = current as Record<string, unknown>;
    if (typeof rec.status === 'number' && Number.isFinite(rec.status)) return rec.status;
    if (typeof rec.statusCode === 'number' && Number.isFinite(rec.statusCode)) return rec.statusCode;
    if (rec.data !== undefined) pending.push(rec.data);
    if (rec.response !== undefined) pending.push(rec.response);
    if (rec.cause !== undefined) pending.push(rec.cause);
  }
  return undefined;
}

function collectErrorText(error: unknown): string {
  if (typeof error === 'string') return error;
  if (!error || typeof error !== 'object') return String(error);
  const parts: string[] = [];
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  for (let depth = 0; pending.length > 0 && depth < 8; depth++) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const rec = current as Record<string, unknown>;
    if (typeof rec.message === 'string') parts.push(rec.message);
    if (typeof rec.responseBody === 'string') parts.push(rec.responseBody);
    if (typeof rec.body === 'string') parts.push(rec.body);
    if (rec.data !== undefined) pending.push(rec.data);
    if (rec.error !== undefined) pending.push(rec.error);
    if (rec.cause !== undefined) pending.push(rec.cause);
  }
  return parts.join('\n');
}

export function isExpiredOpenCodeAuthError(error: unknown, sessionProviderId: string | undefined): boolean {
  const explicitProvider = collectErrorExplicitProvider(error);
  const normalizedSessionProvider = sessionProviderId?.trim().toLowerCase();
  if (normalizedSessionProvider !== undefined && normalizedSessionProvider !== 'opencode') return false;
  if (explicitProvider !== undefined && explicitProvider !== 'opencode') return false;
  if ((explicitProvider ?? normalizedSessionProvider) !== 'opencode') return false;

  const status = collectErrorStatus(error);
  if (status !== undefined && status !== 401) return false;

  const errorType = error && typeof error === 'object'
    ? safeString((error as { type?: unknown }).type)?.toLowerCase() ?? ''
    : '';
  const errorName = error && typeof error === 'object'
    ? safeString((error as { name?: unknown }).name)?.toLowerCase() ?? ''
    : '';
  const code = collectErrorCode(error);
  const combined = collectErrorText(error).toLowerCase();

  const is401 = status === 401;
  const isStatuslessSdkAuth = status === undefined && (errorType === 'provider.auth' || errorName.includes('providerautherror'));
  const hasExpiredKeyMarker = code === 'api_key_expired'
    || /\bapi_key_expired\b/.test(combined)
    || /\bapi[_ ]?key[^a-z0-9]{1,8}expired\b/.test(combined);
  return (is401 || isStatuslessSdkAuth) && hasExpiredKeyMarker;
}

export interface OpenCodeSqliteSessionSnapshot {
  dbPath: string;
  table: 'session_v2' | 'session';
  timeUpdated: number;
  messageCount: number;
  userMessageCount: number;
  latestMessageTime: number;
  hasCompletedAssistantTurn: boolean;
  hasFreeLimitError: boolean;
}

function parseSqliteJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isFreeLimitErrorRecord(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as Record<string, unknown>;
  const typeStr = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
  const nameStr = typeof rec.name === 'string' ? rec.name.toLowerCase() : '';
  const msgStr = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';
  return typeStr.includes('free-limit')
    || nameStr.includes('free-limit')
    || msgStr.includes('free usage limit');
}

export function isRecoverableFreeLimitOnlyEmbeddedSession(
  snapshot: Pick<OpenCodeSqliteSessionSnapshot, 'hasCompletedAssistantTurn' | 'hasFreeLimitError'> & { userMessageCount?: number } | null,
): boolean {
  return Boolean(
    snapshot
    && (snapshot.userMessageCount ?? 0) <= 1
    && !snapshot.hasCompletedAssistantTurn
    && snapshot.hasFreeLimitError,
  );
}

export interface OpenCodeSqliteInspectionListResult {
  snapshots: OpenCodeSqliteSessionSnapshot[];
  hadReadError: boolean;
}

export interface OpenCodeSqliteInspectionResult {
  snapshot: OpenCodeSqliteSessionSnapshot | null;
  hadReadError: boolean;
}

/**
 * Shared conservative classifier for whether an embedded OpenCode session may be
 * graduated onto a fresh CLI session without discarding user conversation.
 */
export function isGraduatableEmbeddedSession(
  inspection: OpenCodeSqliteInspectionResult,
  options: { isWelcomeSession?: boolean; allowMissingWelcome?: boolean } = {},
): boolean {
  if (inspection.hadReadError) {
    return false;
  }
  const snapshot = inspection.snapshot;
  if (!snapshot) {
    return Boolean(options.allowMissingWelcome && options.isWelcomeSession);
  }
  // Never discard multi-user-turn sessions or any session with real Q&A (user message + completed assistant turn).
  if (snapshot.userMessageCount > 1) {
    return false;
  }
  if (snapshot.userMessageCount > 0 && snapshot.hasCompletedAssistantTurn) {
    return false;
  }
  if (snapshot.messageCount === 0) {
    return true;
  }
  if (snapshot.userMessageCount === 0 && (!snapshot.hasCompletedAssistantTurn || snapshot.hasFreeLimitError || options.isWelcomeSession)) {
    return true;
  }
  return isRecoverableFreeLimitOnlyEmbeddedSession(snapshot);
}

/** Compare completeness of two copies of the same session ID.
 *  Ordering: (1) `messageCount` strictly outranks timestamps, (2) `latestMessageTime`
 *  (actual conversation activity) outranks metadata touches, (3) `timeUpdated` breaks
 *  ties when sessions are empty or have equal latest message timestamps. */
export function compareOpenCodeSessionSnapshots(
  a: Pick<OpenCodeSqliteSessionSnapshot, 'messageCount' | 'timeUpdated' | 'latestMessageTime'>,
  b: Pick<OpenCodeSqliteSessionSnapshot, 'messageCount' | 'timeUpdated' | 'latestMessageTime'>,
): number {
  if (a.messageCount !== b.messageCount) return a.messageCount - b.messageCount;
  if (a.latestMessageTime !== b.latestMessageTime) return a.latestMessageTime - b.latestMessageTime;
  return a.timeUpdated - b.timeUpdated;
}

export async function inspectOpenCodeSqliteSessionsDetailed(
  sessionId: string,
  dbPaths: readonly string[],
): Promise<OpenCodeSqliteInspectionListResult> {
  if (!sessionId.trim() || dbPaths.length === 0) return { snapshots: [], hadReadError: false };
  let DatabaseSyncCtor: typeof import('node:sqlite')['DatabaseSync'];
  try {
    ({ DatabaseSync: DatabaseSyncCtor } = await import('node:sqlite'));
  } catch {
    return { snapshots: [], hadReadError: true };
  }
  const results: OpenCodeSqliteSessionSnapshot[] = [];
  let hadReadError = false;
  for (const dbFile of dbPaths) {
    try {
      statSync(dbFile);
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
        hadReadError = true;
      }
      continue;
    }
    let db: import('node:sqlite').DatabaseSync | null = null;
    try {
      db = new DatabaseSyncCtor(dbFile, { readOnly: true, timeout: 2000 });
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session', 'session_v2', 'message', 'session_message')").all() as Array<{ name: string }>)
          .map((t) => t.name),
      );
      if (tables.has('session_v2')) {
        const rowV2 = db.prepare('SELECT time_created, time_updated FROM session_v2 WHERE id = ? LIMIT 1').get(sessionId) as
          | { time_created?: number; time_updated?: number }
          | undefined;
        if (rowV2) {
          let messageCount = 0;
          let userMessageCount = 0;
          let latestMessageTime = 0;
          let hasCompletedAssistantTurn = false;
          let hasFreeLimitError = false;
          if (tables.has('session_message')) {
            const msgRows = db.prepare(
              'SELECT type, time_created, time_updated, data FROM session_message WHERE session_id = ?',
            ).all(sessionId) as Array<{ type?: unknown; time_created?: number; time_updated?: number; data?: unknown }>;
            messageCount = msgRows.length;
            for (const row of msgRows) {
              if (row.type === 'user') userMessageCount += 1;
              const t = Number(row.time_updated ?? row.time_created ?? 0);
              if (t > latestMessageTime) latestMessageTime = t;
              const parsed = parseSqliteJsonRecord(row.data);
              if (!parsed) continue;
              if (isFreeLimitErrorRecord(parsed.error)) {
                hasFreeLimitError = true;
              }
              if (row.type === 'assistant') {
                const hasError = Boolean(parsed.error);
                const finish = typeof parsed.finish === 'string' ? parsed.finish : undefined;
                const hasContent = Array.isArray(parsed.content) && parsed.content.length > 0;
                const timeRec = parsed.time && typeof parsed.time === 'object' ? (parsed.time as Record<string, unknown>) : undefined;
                const hasCompletedTime = timeRec?.completed !== undefined;
                if (!hasError && finish !== 'error' && (hasContent || (finish !== undefined && finish !== '') || hasCompletedTime)) {
                  hasCompletedAssistantTurn = true;
                }
              }
            }
          }
          results.push({
            dbPath: dbFile,
            table: 'session_v2',
            timeUpdated: Number(rowV2.time_updated ?? rowV2.time_created ?? 0),
            messageCount,
            userMessageCount,
            latestMessageTime,
            hasCompletedAssistantTurn,
            hasFreeLimitError,
          });
          continue;
        }
      }
      if (tables.has('session')) {
        const rowV1 = db.prepare('SELECT time_created, time_updated FROM session WHERE id = ? LIMIT 1').get(sessionId) as
          | { time_created?: number; time_updated?: number }
          | undefined;
        if (rowV1) {
          let messageCount = 0;
          let userMessageCount = 0;
          let latestMessageTime = 0;
          let hasCompletedAssistantTurn = false;
          let hasFreeLimitError = false;
          if (tables.has('message')) {
            const msgRows = db.prepare(
              'SELECT time_created, time_updated, data FROM message WHERE session_id = ?',
            ).all(sessionId) as Array<{ time_created?: number; time_updated?: number; data?: unknown }>;
            messageCount = msgRows.length;
            for (const row of msgRows) {
              const t = Number(row.time_updated ?? row.time_created ?? 0);
              if (t > latestMessageTime) latestMessageTime = t;
              const parsed = parseSqliteJsonRecord(row.data);
              if (!parsed) continue;
              if (parsed.role === 'user') userMessageCount += 1;
              if (isFreeLimitErrorRecord(parsed.error)) {
                hasFreeLimitError = true;
              }
              if (parsed.role === 'assistant') {
                const hasError = Boolean(parsed.error);
                const finish = typeof parsed.finish === 'string' ? parsed.finish : undefined;
                if (!hasError && finish !== 'error') {
                  hasCompletedAssistantTurn = true;
                }
              }
            }
          }
          results.push({
            dbPath: dbFile,
            table: 'session',
            timeUpdated: Number(rowV1.time_updated ?? rowV1.time_created ?? 0),
            messageCount,
            userMessageCount,
            latestMessageTime,
            hasCompletedAssistantTurn,
            hasFreeLimitError,
          });
        }
      }
    } catch {
      hadReadError = true;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
    }
  }
  return { snapshots: results, hadReadError };
}

export async function inspectOpenCodeSqliteSessions(
  sessionId: string,
  dbPaths: readonly string[],
): Promise<OpenCodeSqliteSessionSnapshot[]> {
  return (await inspectOpenCodeSqliteSessionsDetailed(sessionId, dbPaths)).snapshots;
}

export async function inspectOpenCodeSqliteSessionDetailed(
  sessionId: string,
  dbPaths: readonly string[],
): Promise<OpenCodeSqliteInspectionResult> {
  const { snapshots, hadReadError } = await inspectOpenCodeSqliteSessionsDetailed(sessionId, dbPaths);
  if (snapshots.length === 0) return { snapshot: null, hadReadError };
  snapshots.sort((a, b) => compareOpenCodeSessionSnapshots(b, a));
  return { snapshot: snapshots[0] ?? null, hadReadError };
}

export async function inspectOpenCodeSqliteSession(
  sessionId: string,
  dbPaths: readonly string[],
): Promise<OpenCodeSqliteSessionSnapshot | null> {
  return (await inspectOpenCodeSqliteSessionDetailed(sessionId, dbPaths)).snapshot;
}

export async function hasSessionInOpenCodeSqliteDb(
  sessionId: string,
  dbPaths: readonly string[],
): Promise<boolean> {
  return (await inspectOpenCodeSqliteSession(sessionId, dbPaths)) !== null;
}
