import { execFile, spawn, type SpawnOptions } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openBindFailurePrompt, type BindFailurePromptOutcome } from './bind-failure-prompt.js';
import { normalizePcAppLocale, tPcApp, type PcAppLocale } from './i18n.js';
import type { LocalNodePublicIdentity } from './local-node-ipc.js';
import type { PromptWindowFactory } from './server-prompt.js';
import { normalizeServerOrigin } from './servers.js';
import {
  getApiKeyScopeBindOnly,
  getEphemeralBindTokenRoute,
  getUserApiKeysRoute,
} from './shared-api-key-bind.js';

/** Matches shared/cookie-names.ts constants without breaking pc-app's rootDir. */
export const COOKIE_SESSION = 'rcc_session';
export const COOKIE_CSRF = 'rcc_csrf';
export const HEADER_CSRF = 'X-CSRF-Token';
const SERVER_LIST_ROUTE = '/api/server';
const OWNERSHIP_PROBE_TIMEOUT_MS = 10_000;

type ServerBindingOwnership = 'owned' | 'unowned' | 'indeterminate';

export interface ServerCredentials {
  serverId: string;
  token: string;
  workerUrl: string;
  serverName: string;
  boundAt: number;
}

export interface BoundServerSummary {
  serverName: string;
  workerUrl: string;
}

interface BindCredential {
  secret: string;
  keyId?: string;
  ownsKeyRow: boolean;
  expiresAt?: number;
}

const EPHEMERAL_RETRY_MIN_REMAINING_MS = 30_000;

function isReusableCredentialValid(credential: BindCredential, now = Date.now()): boolean {
  if (credential.expiresAt != null && credential.expiresAt - now <= EPHEMERAL_RETRY_MIN_REMAINING_MS) {
    return false;
  }
  return true;
}

export interface CookieLike {
  name: string;
  value?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
}

export interface CookiesChangeEventLike {
  on(
    event: 'changed',
    listener: (
      event: unknown,
      cookie: CookieLike,
      cause: unknown,
      removed: boolean,
    ) => void,
  ): unknown;
  get(filter: { url: string; name: string }): Promise<CookieLike[]>;
}

export interface BindMessageBoxOptions {
  type: 'info' | 'question' | 'warning' | 'error';
  title: string;
  message: string;
  detail?: string;
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
}

export type BindErrorKind =
  | 'mint_key_unknown'
  | 'mint_key_rejected'
  | 'cli_failed_revoked'
  | 'cli_failed_uncertain';

export class BindError extends Error {
  readonly kind: BindErrorKind;
  readonly keyId?: string;
  readonly manualCommand?: string;
  readonly stderr?: string;
  readonly retainedOwnedKey?: boolean;
  readonly noNewKeyCreated?: boolean;

  constructor(
    kind: BindErrorKind,
    message: string,
    extra?: {
      keyId?: string;
      manualCommand?: string;
      stderr?: string;
      retainedOwnedKey?: boolean;
      noNewKeyCreated?: boolean;
    },
  ) {
    super(message);
    this.name = 'BindError';
    this.kind = kind;
    this.keyId = extra?.keyId;
    this.manualCommand = extra?.manualCommand;
    this.stderr = extra?.stderr;
    this.retainedOwnedKey = extra?.retainedOwnedKey;
    this.noNewKeyCreated = extra?.noNewKeyCreated;
  }
}

export interface CliRunResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  error?: Error;
  spawned?: boolean;
  abortedBeforeLaunch?: boolean;
}

export const DEFAULT_TRANSIENT_SPAWN_RETRY_DELAYS_MS = [350, 700, 1400] as const;

export interface CliRunOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  platform?: NodeJS.Platform;
  existsSync?: (filePath: string) => boolean;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  spawnImpl?: typeof spawn;
  shouldAbort?: () => boolean;
  waitBeforeLaunch?: () => Promise<boolean>;
}

export type CliRunner = (
  command: string,
  args: string[],
  options: CliRunOptions,
) => Promise<CliRunResult>;

export type TmuxProbe = (env: NodeJS.ProcessEnv) => Promise<boolean> | boolean;

export interface BindCoordinatorDeps {
  platform: NodeJS.Platform;
  locale?: PcAppLocale | string;
  getCurrentTrustedOrigin: () => string | null;
  onDidNavigateTrustedOrigin: (listener: (origin: string) => void) => () => void;
  showMessageBox: (options: BindMessageBoxOptions) => Promise<{ response: number }>;
  showNotification: (options: { title: string; body: string }) => void;
  createPromptWindow?: PromptWindowFactory;
  writeClipboardText?: (text: string) => Promise<void> | void;
  readControlledNodeIdentity?: () => LocalNodePublicIdentity | null;
  onStateChanged?: (event?: { reason?: 'bind' }) => void;
  hostname?: () => string;
  imcodesHome?: string;
  plistPath?: string;
  resourcesPath?: string;
  imcodesBinPath?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  existsSync?: (filePath: string) => boolean;
  readFileSync?: (filePath: string, encoding: 'utf8') => string;
  probeSystemTmux?: TmuxProbe;
  runCli?: CliRunner;
  sleep?: (ms: number) => Promise<void>;
  spawnRetryDelaysMs?: readonly number[];
  spawnImpl?: typeof spawn;
  mintTimeoutMs?: number;
  cliTimeoutMs?: number;
  keptBindingStorePath?: string;
}

export function tryNormalizeServerOrigin(raw: string): string | null {
  try {
    return normalizeServerOrigin(raw);
  } catch {
    return null;
  }
}

export interface BundledTmuxEnvResult {
  env: NodeJS.ProcessEnv;
  usedBundledTmux: boolean;
  bundledBinDir?: string;
  terminfoDirs?: string;
}

export interface LaunchAgentIssue {
  status: 'ok' | 'not_installed' | 'skipped_non_darwin' | 'invalid_plist' | 'missing_paths';
  missingPrograms: string[];
  missingBundledPaths: string[];
  warningTitle?: string;
  warningMessage?: string;
  warningDetail?: string;
  rebindRequested?: boolean;
}

export interface BindAttemptOutcome {
  status:
    | 'bound'
    | 'untrusted'
    | 'in_flight'
    | 'no_cookie'
    | 'no_csrf_cookie'
    | 'already_asked'
    | 'kept_existing'
    | 'failed';
  error?: BindError;
}

export function resolveImcodesHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const configured = env.IMCODES_HOME?.trim();
  return configured || path.join(homeDir, '.imcodes');
}

export function resolveDefaultLaunchAgentPlistPath(
  homeDir: string = os.homedir(),
): string {
  return path.join(homeDir, 'Library', 'LaunchAgents', 'imcodes.daemon.plist');
}

export function resolveImcodesBinPath(options: {
  platform: NodeJS.Platform;
  imcodesBinPath?: string;
  resourcesPath?: string;
  env?: NodeJS.ProcessEnv;
  existsSync?: (filePath: string) => boolean;
}): string {
  const env = options.env ?? process.env;
  const checkExists = options.existsSync ?? existsSync;
  const explicit = options.imcodesBinPath?.trim() || env.IMCODES_BIN_PATH?.trim();
  if (explicit) return explicit;

  const isWin = options.platform === 'win32';
  const exeName = isWin ? 'imcodes.exe' : 'imcodes';
  const runtimeCliName = isWin ? 'imcodes.cmd' : 'imcodes';
  if (options.resourcesPath) {
    const bundledRuntimeCli = path.join(options.resourcesPath, 'daemon-runtime', 'bin', runtimeCliName);
    if (checkExists(bundledRuntimeCli)) return bundledRuntimeCli;
    const direct = path.join(options.resourcesPath, exeName);
    if (checkExists(direct)) return direct;
    const nested = path.join(options.resourcesPath, 'bin', exeName);
    if (checkExists(nested)) return nested;
  }
  return exeName;
}

function quoteWindowsCmdToken(token: string): string {
  if (/[\0\r\n]/u.test(token)) {
    throw new Error('command token contains forbidden control characters');
  }
  if (token.includes('"')) {
    throw new Error('command token cannot contain double quotes for cmd.exe');
  }
  if (token.length === 0) return '""';
  if (!/[\s&|<>^()%!]/u.test(token)) return token;
  return `"${token}"`;
}

export function resolveBundledDaemonRuntimeDirectTarget(
  command: string,
  platform: NodeJS.Platform,
  checkExists: (filePath: string) => boolean = existsSync,
): { nodePath: string; entryPath: string } | null {
  const pathOps = platform === 'win32' && !command.includes('/') ? path.win32 : path;
  const cmdBase = pathOps.basename(command).toLowerCase();
  const cmdDir = pathOps.dirname(command);
  const candidateRoots: string[] = [];

  if (
    (cmdBase === 'imcodes.cmd' || cmdBase === 'imcodes')
    && pathOps.basename(cmdDir).toLowerCase() === 'bin'
  ) {
    candidateRoots.push(pathOps.dirname(cmdDir));
  }
  if (cmdBase === 'imcodes.exe' || cmdBase === 'imcodes') {
    candidateRoots.push(pathOps.join(cmdDir, 'daemon-runtime'));
  }

  for (const runtimeRoot of candidateRoots) {
    const entryPath = pathOps.join(runtimeRoot, 'package', 'dist', 'src', 'index.js');
    if (!checkExists(entryPath)) continue;
    const nodeCandidates = platform === 'win32'
      ? [pathOps.join(runtimeRoot, 'node.exe'), pathOps.join(runtimeRoot, 'bin', 'node.exe')]
      : [pathOps.join(runtimeRoot, 'bin', 'node')];
    for (const nodePath of nodeCandidates) {
      if (checkExists(nodePath)) {
        return { nodePath, entryPath };
      }
    }
  }
  return null;
}

function resolveCliSpawnInvocation(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  checkExists: (filePath: string) => boolean = existsSync,
): { file: string; args: string[]; windowsVerbatimArguments?: boolean; usedCmdWrapper: boolean } {
  const directRuntime = resolveBundledDaemonRuntimeDirectTarget(command, platform, checkExists);
  if (directRuntime) {
    return {
      file: directRuntime.nodePath,
      args: [directRuntime.entryPath, ...args],
      usedCmdWrapper: false,
    };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/iu.test(command)) {
    const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim() || 'cmd.exe';
    const cmdLine = [command, ...args].map(quoteWindowsCmdToken).join(' ');
    return {
      file: comspec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      windowsVerbatimArguments: true,
      usedCmdWrapper: true,
    };
  }
  return { file: command, args: [...args], usedCmdWrapper: false };
}

function isCommandResolvableOnPath(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  checkExists: (filePath: string) => boolean,
): boolean {
  if (path.isAbsolute(command) || /[\\/]/u.test(command)) {
    return checkExists(command);
  }
  const pathRaw = env.PATH ?? env.Path ?? '';
  if (!pathRaw) return false;
  const sep = platform === 'win32' ? ';' : ':';
  const candidates = platform === 'win32' && !/\.[a-z0-9]+$/iu.test(command)
    ? [`${command}.cmd`, `${command}.exe`, command]
    : [command];
  for (const dir of pathRaw.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const candidate of candidates) {
      if (checkExists(path.join(trimmed, candidate))) return true;
    }
  }
  return false;
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function quotePowerShellArg(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function formatManualBindCommand(options: {
  platform: NodeJS.Platform;
  imcodesPath: string;
  explicitOverride: boolean;
  env: NodeJS.ProcessEnv;
  existsSync: (filePath: string) => boolean;
  origin: string;
  apiKey: string;
  host: string;
}): string | undefined {
  const usable = options.explicitOverride
    || path.isAbsolute(options.imcodesPath)
    || /[\\/]/u.test(options.imcodesPath)
    || isCommandResolvableOnPath(options.imcodesPath, options.platform, options.env, options.existsSync);
  if (!usable) return undefined;
  const bindUrl = `${options.origin}/bind/${options.apiKey}`;
  if (options.platform === 'win32') {
    return `& ${quotePowerShellArg(options.imcodesPath)} bind ${quotePowerShellArg(bindUrl)} ${quotePowerShellArg(options.host)} --skip-controlled-node`;
  }
  return `${quotePosixShellArg(options.imcodesPath)} bind ${quotePosixShellArg(bindUrl)} ${quotePosixShellArg(options.host)} --skip-controlled-node`;
}

function redactBindSecret(text: string, apiKey: string): string {
  if (!text || !apiKey) return text;
  return text.split(apiKey).join('[REDACTED]');
}

/**
 * Verify a cookie event belongs strictly to `origin` and matches `cookieName`.
 */
export function sameOriginNamedCookie(
  cookie: CookieLike,
  origin: string,
  cookieName: string,
): boolean {
  if (cookie.name !== cookieName) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  if (cookie.secure === true && parsed.protocol !== 'https:') {
    return false;
  }
  const rawDomain = cookie.domain?.trim().toLowerCase() ?? '';
  if (!rawDomain) return false;
  const domain = rawDomain.startsWith('.') ? rawDomain.slice(1) : rawDomain;
  if (!domain) return false;

  const host = parsed.hostname.toLowerCase();
  const hostMatches = host === domain || host.endsWith(`.${domain}`);
  if (!hostMatches) return false;

  const cookiePath = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  if (cookiePath === '/') return true;
  return (
    parsed.pathname === cookiePath ||
    parsed.pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`)
  );
}

/**
 * Verify a cookie event belongs strictly to `origin` and matches COOKIE_SESSION (`rcc_session`).
 */
export function sameOriginCookie(cookie: CookieLike, origin: string): boolean {
  return sameOriginNamedCookie(cookie, origin, COOKIE_SESSION);
}

/**
 * Build Origin + double-submit CSRF Cookie/Header fields required by csrfMiddleware on mutating requests.
 */
function buildAuthenticatedCsrfHeaders(
  origin: string,
  sessionValue: string,
  csrfValue: string,
  extra?: Record<string, string>,
): { requestOrigin: string; headers: Record<string, string> } {
  const requestOrigin = tryNormalizeServerOrigin(origin) ?? origin.replace(/\/+$/, '');
  return {
    requestOrigin,
    headers: {
      ...extra,
      origin: requestOrigin,
      cookie: `${COOKIE_SESSION}=${sessionValue}; ${COOKIE_CSRF}=${csrfValue}`,
      [HEADER_CSRF]: csrfValue,
    },
  };
}

export function readServerJsonOrNull(
  imcodesHome: string,
  fsDeps?: {
    existsSync?: (filePath: string) => boolean;
    readFileSync?: (filePath: string, encoding: 'utf8') => string;
  },
): ServerCredentials | null {
  const checkExists = fsDeps?.existsSync ?? existsSync;
  const read = fsDeps?.readFileSync ?? readFileSync;
  const serverJsonPath = path.join(imcodesHome, 'server.json');
  if (!checkExists(serverJsonPath)) return null;
  let raw: string;
  try {
    raw = read(serverJsonPath, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ServerCredentials> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.workerUrl !== 'string' ||
      !parsed.workerUrl ||
      typeof parsed.serverName !== 'string' ||
      !parsed.serverName
    ) {
      return null;
    }
    return {
      serverId: typeof parsed.serverId === 'string' ? parsed.serverId : '',
      token: typeof parsed.token === 'string' ? parsed.token : '',
      workerUrl: parsed.workerUrl,
      serverName: parsed.serverName,
      boundAt: typeof parsed.boundAt === 'number' ? parsed.boundAt : 0,
    };
  } catch {
    return null;
  }
}

export function serverJsonExistsOnDisk(
  imcodesHome: string,
  checkExists: (filePath: string) => boolean = existsSync,
): boolean {
  return checkExists(path.join(imcodesHome, 'server.json'));
}

async function defaultProbeSystemTmux(env: NodeJS.ProcessEnv): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    execFile('tmux', ['-V'], { env, timeout: 5000 }, (err) => {
      resolve(!err);
    });
  });
}

const TRANSIENT_SPAWN_ERROR_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);

function isConfirmedPreLaunchFailure(result: CliRunResult): boolean {
  return (
    result.spawned === false &&
    result.error != null &&
    result.status === null &&
    result.signal === null &&
    !result.timedOut
  );
}

function isRetryablePreLaunchSpawnError(result: CliRunResult): boolean {
  if (!isConfirmedPreLaunchFailure(result)) {
    return false;
  }
  const code = (result.error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && TRANSIENT_SPAWN_ERROR_CODES.has(code);
}

function extractJwtAccountSubject(sessionValue: string): string | null {
  const parts = sessionValue.split('.');
  if (parts.length !== 3) return null;
  const payloadB64 = parts[1];
  if (!payloadB64) return null;
  try {
    const normalized = payloadB64.replaceAll('-', '+').replaceAll('_', '/');
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(json) as { sub?: unknown } | null;
    if (parsed && typeof parsed.sub === 'string' && parsed.sub.trim().length > 0) {
      return `sub:${parsed.sub.trim()}`;
    }
  } catch {
    return null;
  }
  return null;
}

function isSameAccountSession(prevSessionValue: string, nextSessionValue: string): boolean {
  if (prevSessionValue === nextSessionValue) return true;
  const prevSub = extractJwtAccountSubject(prevSessionValue);
  const nextSub = extractJwtAccountSubject(nextSessionValue);
  if (prevSub !== null && nextSub !== null) {
    return prevSub === nextSub;
  }
  return false;
}

async function runCliOnce(
  command: string,
  args: string[],
  options: CliRunOptions,
): Promise<CliRunResult> {
  const effectivePlatform = options.platform ?? process.platform;
  const spawnFn = options.spawnImpl ?? spawn;
  const checkExists = options.existsSync ?? existsSync;
  return await new Promise<CliRunResult>((resolve) => {
    let invocation: { file: string; args: string[]; windowsVerbatimArguments?: boolean; usedCmdWrapper: boolean };
    try {
      invocation = resolveCliSpawnInvocation(command, args, effectivePlatform, options.env, checkExists);
    } catch (err) {
      resolve({
        status: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        error: err instanceof Error ? err : new Error(String(err)),
        spawned: false,
      });
      return;
    }
    const spawnOpts: SpawnOptions = {
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(effectivePlatform === 'win32' ? { windowsHide: true } : {}),
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    };
    let child;
    try {
      child = spawnFn(invocation.file, invocation.args, spawnOpts);
    } catch (err) {
      resolve({
        status: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        error: err instanceof Error ? err : new Error(String(err)),
        spawned: false,
      });
      return;
    }

    let didSpawn = typeof child.pid === 'number';
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      if (
        effectivePlatform === 'win32'
        && invocation.usedCmdWrapper
        && spawnFn === spawn
        && typeof child.pid === 'number'
      ) {
        try {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } catch {
          // Best-effort process tree termination when custom .cmd wrapper was used.
        }
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-exited child.
      }
      forceKillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore already-exited child.
        }
      }, 500);
      if (typeof forceKillTimer.unref === 'function') {
        forceKillTimer.unref();
      }
    }, options.timeoutMs);

    child.on('spawn', () => {
      didSpawn = true;
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve({
        status: null,
        signal: null,
        timedOut,
        stdout,
        stderr,
        error: err,
        spawned: didSpawn,
      });
    });
    child.on('close', (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve({
        status,
        signal,
        timedOut,
        stdout,
        stderr,
        spawned: true,
      });
    });
  });
}

export async function defaultRunCli(
  command: string,
  args: string[],
  options: CliRunOptions,
): Promise<CliRunResult> {
  const retryDelays = options.retryDelaysMs ?? DEFAULT_TRANSIENT_SPAWN_RETRY_DELAYS_MS;
  const sleepFn =
    options.sleep ??
    ((ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve()));
  let attempt = 0;
  let lastResult: CliRunResult | null = null;
  while (true) {
    if (options.waitBeforeLaunch && !(await options.waitBeforeLaunch())) {
      return (
        lastResult ?? {
          status: null,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          error: new Error('Bind aborted before CLI launch'),
          spawned: false,
          abortedBeforeLaunch: true,
        }
      );
    }
    if (options.shouldAbort?.()) {
      return (
        lastResult ?? {
          status: null,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          error: new Error('Bind aborted before CLI launch'),
          spawned: false,
          abortedBeforeLaunch: true,
        }
      );
    }
    const result = await runCliOnce(command, args, options);
    lastResult = result;
    if (!isRetryablePreLaunchSpawnError(result) || attempt >= retryDelays.length || options.shouldAbort?.()) {
      return result;
    }
    const delayMs = retryDelays[attempt] ?? 0;
    attempt += 1;
    await sleepFn(delayMs);
  }
}

/**
 * §4.5: Check system `tmux -V` on untouched user PATH first. If present, leave PATH
 * untouched. Only when missing on macOS and bundled `Contents/Resources/bin/tmux` exists,
 * prepend bundled bin dir to PATH and set `TERMINFO_DIRS` when bundled terminfo exists.
 */
export async function ensureBundledTmuxEnv(options: {
  platform: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  existsSync?: (filePath: string) => boolean;
  probeSystemTmux?: TmuxProbe;
}): Promise<BundledTmuxEnvResult> {
  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  const probe = options.probeSystemTmux ?? defaultProbeSystemTmux;
  const checkExists = options.existsSync ?? existsSync;

  const hasSystemTmux = await probe(baseEnv);
  if (hasSystemTmux) {
    return { env: baseEnv, usedBundledTmux: false };
  }

  if (options.platform === 'darwin' && options.resourcesPath) {
    const binDir = path.join(options.resourcesPath, 'bin');
    const bundledTmux = path.join(binDir, 'tmux');
    if (checkExists(bundledTmux)) {
      const nextPath = baseEnv.PATH ? `${binDir}:${baseEnv.PATH}` : binDir;
      const nextEnv: NodeJS.ProcessEnv = {
        ...baseEnv,
        PATH: nextPath,
      };
      const terminfoDir = path.join(options.resourcesPath, 'terminfo');
      let terminfoDirs: string | undefined;
      if (checkExists(terminfoDir)) {
        const extra = baseEnv.TERMINFO_DIRS?.trim();
        terminfoDirs = extra
          ? `${terminfoDir}:${extra}:/usr/share/terminfo`
          : `${terminfoDir}:/usr/share/terminfo`;
        nextEnv.TERMINFO_DIRS = terminfoDirs;
      }
      return {
        env: nextEnv,
        usedBundledTmux: true,
        bundledBinDir: binDir,
        ...(terminfoDirs ? { terminfoDirs } : {}),
      };
    }
  }

  return { env: baseEnv, usedBundledTmux: false };
}

function xmlUnescape(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function parseLaunchAgentPlistPaths(xml: string): {
  programArguments: string[] | null;
  pathEnv: string | null;
} {
  const progMatch = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(xml);
  const programArguments = progMatch
    ? [...progMatch[1]!.matchAll(/<string>([\s\S]*?)<\/string>/gu)].map((m) =>
        xmlUnescape(m[1]!.trim()),
      )
    : null;

  const envMatch = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/u.exec(xml);
  let pathEnv: string | null = null;
  if (envMatch) {
    const pathMatch = /<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/u.exec(envMatch[1]!);
    if (pathMatch) {
      pathEnv = xmlUnescape(pathMatch[1]!.trim());
    }
  }
  return { programArguments, pathEnv };
}

/**
 * §4.5: Inspect existing `~/Library/LaunchAgents/imcodes.daemon.plist` on macOS startup.
 * Validates BOTH `ProgramArguments` target files and any bundled `Contents/Resources/bin`
 * entry in `EnvironmentVariables.PATH`, issuing distinct warnings without modifying the plist.
 */
export function inspectMacosLaunchAgentPlist(options: {
  platform: NodeJS.Platform;
  plistPath: string;
  locale?: PcAppLocale | string;
  existsSync?: (filePath: string) => boolean;
  readFileSync?: (filePath: string, encoding: 'utf8') => string;
}): LaunchAgentIssue {
  const locale = normalizePcAppLocale(options.locale);
  if (options.platform !== 'darwin') {
    return {
      status: 'skipped_non_darwin',
      missingPrograms: [],
      missingBundledPaths: [],
    };
  }
  const checkExists = options.existsSync ?? existsSync;
  const read = options.readFileSync ?? readFileSync;
  if (!checkExists(options.plistPath)) {
    return {
      status: 'not_installed',
      missingPrograms: [],
      missingBundledPaths: [],
    };
  }

  let xml: string;
  try {
    xml = read(options.plistPath, 'utf8');
  } catch {
    return {
      status: 'invalid_plist',
      missingPrograms: [],
      missingBundledPaths: [],
      warningTitle: tPcApp(locale, 'launchAgent.unreadable.title'),
      warningMessage: tPcApp(locale, 'launchAgent.unreadable.message'),
      warningDetail: tPcApp(locale, 'launchAgent.unreadable.detail', { plistPath: options.plistPath }),
    };
  }

  const { programArguments, pathEnv } = parseLaunchAgentPlistPaths(xml);
  const missingPrograms: string[] = [];
  if (programArguments && programArguments.length > 0) {
    const executable = programArguments[0]!;
    if (executable && !checkExists(executable)) {
      missingPrograms.push(executable);
    }
    const entryArg = programArguments[1];
    if (entryArg && entryArg.includes('/') && !checkExists(entryArg)) {
      missingPrograms.push(entryArg);
    }
  }

  const missingBundledPaths: string[] = [];
  if (pathEnv) {
    for (const dir of pathEnv.split(':')) {
      const trimmed = dir.trim();
      if (!trimmed) continue;
      if (trimmed.includes('Contents/Resources/bin') && !checkExists(trimmed)) {
        missingBundledPaths.push(trimmed);
      }
    }
  }

  if (missingPrograms.length === 0 && missingBundledPaths.length === 0) {
    return { status: 'ok', missingPrograms: [], missingBundledPaths: [] };
  }

  let warningMessage: string;
  const detailParts: string[] = [];
  if (missingPrograms.length > 0 && missingBundledPaths.length > 0) {
    warningMessage = tPcApp(locale, 'launchAgent.missing.bothMessage');
    detailParts.push(
      tPcApp(locale, 'launchAgent.missing.programsDetail', { paths: missingPrograms.join('\n  ') }),
    );
    detailParts.push(
      tPcApp(locale, 'launchAgent.missing.tmuxDetail', { paths: missingBundledPaths.join('\n  ') }),
    );
  } else if (missingPrograms.length > 0) {
    warningMessage = tPcApp(locale, 'launchAgent.missing.progMessage');
    detailParts.push(
      tPcApp(locale, 'launchAgent.missing.programsDetail', { paths: missingPrograms.join('\n  ') }),
    );
  } else {
    warningMessage = tPcApp(locale, 'launchAgent.missing.tmuxMessage');
    detailParts.push(
      tPcApp(locale, 'launchAgent.missing.tmuxDetail', { paths: missingBundledPaths.join('\n  ') }),
    );
  }
  detailParts.push(tPcApp(locale, 'launchAgent.missing.footerDetail'));

  return {
    status: 'missing_paths',
    missingPrograms,
    missingBundledPaths,
    warningTitle: tPcApp(locale, 'launchAgent.missing.title'),
    warningMessage,
    warningDetail: detailParts.join('\n\n'),
  };
}

export class BindCoordinator {
  private readonly inFlight = new Set<string>();
  private readonly pendingAuthRecheck = new Map<string, CookiesChangeEventLike>();
  private readonly pendingAccountSwitchRecheck = new Set<string>();
  private readonly clearedWhileInFlight = new Set<string>();
  private readonly activeSessionCookies = new Map<string, string>();
  private readonly lastSessionCookies = new Map<string, string>();
  private readonly pendingSessionVerify = new Map<string, { seq: number; promise: Promise<boolean> }>();
  private sessionVerifySeq = 0;
  private readonly askedThisLogin = new Set<string>();
  private readonly askedSameOriginMismatchThisLogin = new Map<string, Set<string>>();
  private readonly clearEpochs = new Map<string, number>();
  private readonly activeFailurePromptCancels = new Map<string, Set<() => void>>();
  private readonly pendingRevokeControllers = new Set<AbortController>();
  private readonly attachedSessions = new WeakSet<object>();
  private disposed = false;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly checkExists: (filePath: string) => boolean;
  private readonly readFile: (filePath: string, encoding: 'utf8') => string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly imcodesHome: string;
  private readonly plistPath: string;
  private readonly getHostname: () => string;
  private readonly runCli: CliRunner;
  private readonly mintTimeoutMs: number;
  private readonly cliTimeoutMs: number;
  private readonly keptBindingStorePath: string | null;
  private keptBindings: Record<string, string>;
  private locale: PcAppLocale;

  constructor(private readonly deps: BindCoordinatorDeps) {
    this.locale = normalizePcAppLocale(deps.locale);
    this.baseEnv = deps.env ?? process.env;
    this.fetchImpl = deps.fetch ?? globalThis.fetch;
    this.checkExists = deps.existsSync ?? existsSync;
    this.readFile = deps.readFileSync ?? readFileSync;
    this.imcodesHome = deps.imcodesHome ?? resolveImcodesHomeDir(this.baseEnv);
    this.plistPath = deps.plistPath ?? resolveDefaultLaunchAgentPlistPath();
    this.getHostname = deps.hostname ?? (() => os.hostname());
    this.runCli = deps.runCli ?? defaultRunCli;
    this.mintTimeoutMs = deps.mintTimeoutMs ?? 15_000;
    this.cliTimeoutMs = deps.cliTimeoutMs ?? 120_000;
    this.keptBindingStorePath = deps.keptBindingStorePath?.trim() || null;
    this.keptBindings = this.loadPersistedKeptBindings();

    deps.onDidNavigateTrustedOrigin((origin) => {
      void this.maybeBind(origin);
    });
  }

  private loadPersistedKeptBindings(): Record<string, string> {
    if (!this.keptBindingStorePath) return {};
    try {
      if (!this.checkExists(this.keptBindingStorePath)) return {};
      const raw = this.readFile(this.keptBindingStorePath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown; kept?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.kept || typeof parsed.kept !== 'object') {
        return {};
      }
      const result: Record<string, string> = {};
      for (const [targetOrigin, existingOrigin] of Object.entries(parsed.kept as Record<string, unknown>)) {
        if (typeof targetOrigin === 'string' && targetOrigin && typeof existingOrigin === 'string' && existingOrigin) {
          result[targetOrigin] = existingOrigin;
        }
      }
      return result;
    } catch {
      return {};
    }
  }

  private persistKeptBindings(): void {
    if (!this.keptBindingStorePath) return;
    const dir = path.dirname(this.keptBindingStorePath);
    const tmpPath = `${this.keptBindingStorePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(
        tmpPath,
        JSON.stringify({ version: 1, kept: this.keptBindings }, null, 2),
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(tmpPath, this.keptBindingStorePath);
    } catch {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure when storage dir is unwritable.
      }
    }
  }

  private hasPersistedKeptBinding(existingKey: string, targetOrigin: string): boolean {
    if (!this.keptBindingStorePath) return false;
    return this.keptBindings[targetOrigin] === existingKey;
  }

  private recordPersistedKeptBinding(existingKey: string, targetOrigin: string): void {
    if (!this.keptBindingStorePath) return;
    this.keptBindings[targetOrigin] = existingKey;
    this.persistKeptBindings();
  }

  private clearPersistedKeptBinding(targetOrigin: string): void {
    if (!this.keptBindingStorePath) return;
    if (!(targetOrigin in this.keptBindings)) return;
    delete this.keptBindings[targetOrigin];
    this.persistKeptBindings();
  }

  setLocale(locale: PcAppLocale | string): void {
    this.locale = normalizePcAppLocale(locale);
  }

  getBoundSummary(): BoundServerSummary | null {
    const existing = readServerJsonOrNull(this.imcodesHome, {
      existsSync: this.checkExists,
      readFileSync: this.readFile,
    });
    if (!existing) return null;
    return {
      serverName: existing.serverName,
      workerUrl: existing.workerUrl,
    };
  }

  getBoundServerIdForOrigin(origin: string | null): string | null {
    if (!origin) return null;
    const normalizedOrigin = tryNormalizeServerOrigin(origin);
    if (!normalizedOrigin) return null;
    const existing = readServerJsonOrNull(this.imcodesHome, {
      existsSync: this.checkExists,
      readFileSync: this.readFile,
    });
    if (!existing || !existing.serverId) return null;
    const boundOrigin = tryNormalizeServerOrigin(existing.workerUrl);
    if (!boundOrigin || boundOrigin !== normalizedOrigin) return null;
    const trimmedId = existing.serverId.trim();
    return trimmedId || null;
  }

  clearAskedState(origin: string): void {
    this.pendingAuthRecheck.delete(origin);
    this.pendingAccountSwitchRecheck.delete(origin);
    this.pendingSessionVerify.delete(origin);
    this.activeSessionCookies.delete(origin);
    this.lastSessionCookies.delete(origin);
    if (this.inFlight.has(origin)) {
      this.clearedWhileInFlight.add(origin);
    }
    this.clearEpochs.set(origin, (this.clearEpochs.get(origin) ?? 0) + 1);
    this.askedThisLogin.delete(origin);
    this.askedSameOriginMismatchThisLogin.delete(origin);
    const cancels = this.activeFailurePromptCancels.get(origin);
    if (cancels) {
      this.activeFailurePromptCancels.delete(origin);
      for (const cancel of cancels) {
        cancel();
      }
    }
    const targetOrigin = tryNormalizeServerOrigin(origin) ?? origin;
    this.clearPersistedKeptBinding(targetOrigin);
  }

  dispose(): void {
    this.disposed = true;
    this.pendingAuthRecheck.clear();
    this.pendingAccountSwitchRecheck.clear();
    this.clearedWhileInFlight.clear();
    this.pendingSessionVerify.clear();
    this.activeSessionCookies.clear();
    this.lastSessionCookies.clear();
    this.askedSameOriginMismatchThisLogin.clear();
    for (const cancels of this.activeFailurePromptCancels.values()) {
      for (const cancel of cancels) {
        cancel();
      }
    }
    this.activeFailurePromptCancels.clear();
    for (const controller of this.pendingRevokeControllers) {
      controller.abort();
    }
    this.pendingRevokeControllers.clear();
  }

  private isSessionStillActive(origin: string, epochAtStart: number): boolean {
    if (this.disposed) return false;
    if ((this.clearEpochs.get(origin) ?? 0) !== epochAtStart) return false;
    const currentTrusted = this.deps.getCurrentTrustedOrigin();
    if (!currentTrusted) return false;
    const normalizedCurrent = tryNormalizeServerOrigin(currentTrusted) ?? currentTrusted;
    const normalizedOrigin = tryNormalizeServerOrigin(origin) ?? origin;
    return normalizedCurrent === normalizedOrigin;
  }

  private async waitForActiveSession(origin: string, epochAtStart: number): Promise<boolean> {
    while (true) {
      if (!this.isSessionStillActive(origin, epochAtStart)) {
        return false;
      }
      const pending = this.pendingSessionVerify.get(origin);
      if (!pending) {
        return true;
      }
      await pending.promise;
    }
  }

  hasAskedThisLogin(origin: string): boolean {
    return this.askedThisLogin.has(origin);
  }

  isInFlight(origin: string): boolean {
    return this.inFlight.has(origin);
  }

  private cookiesRef: CookiesChangeEventLike | null = null;

  attachCookies(cookies: CookiesChangeEventLike): void {
    this.cookiesRef = cookies;
    if (this.attachedSessions.has(cookies)) return;
    this.attachedSessions.add(cookies);

    cookies.on('changed', (_event, cookie, cause, removed) => {
      if (this.disposed) return;
      const origin = this.deps.getCurrentTrustedOrigin();
      if (!origin) return;
      const isSession = sameOriginNamedCookie(cookie, origin, COOKIE_SESSION);
      const isCsrf = sameOriginNamedCookie(cookie, origin, COOKIE_CSRF);
      if (!isSession && !isCsrf) return;
      if (removed) {
        // Chromium dispatches (removed: true, cause: 'overwrite') right before
        // (removed: false, cause: 'explicit') on sliding Set-Cookie renewals.
        // Only non-overwrite removal of the session cookie represents logout.
        if (isSession && cause !== 'overwrite') {
          this.clearAskedState(origin);
        }
        return;
      }
      if (this.inFlight.has(origin)) {
        const activeSession = this.activeSessionCookies.get(origin);
        if (isSession && activeSession !== undefined) {
          this.pendingAuthRecheck.set(origin, cookies);
          const seq = ++this.sessionVerifySeq;
          const epochAtEvent = this.clearEpochs.get(origin) ?? 0;
          const verifyPromise = Promise.resolve()
            .then(() => cookies.get({ url: origin, name: COOKIE_SESSION }))
            .then((found) => {
              if (this.pendingSessionVerify.get(origin)?.seq === seq) {
                this.pendingSessionVerify.delete(origin);
              }
              if (
                this.disposed ||
                !this.inFlight.has(origin) ||
                (this.clearEpochs.get(origin) ?? 0) !== epochAtEvent
              ) {
                return false;
              }
              const currentOrigin = this.deps.getCurrentTrustedOrigin();
              if (!currentOrigin) return false;
              const normCurrent = tryNormalizeServerOrigin(currentOrigin) ?? currentOrigin;
              const normOrigin = tryNormalizeServerOrigin(origin) ?? origin;
              if (normCurrent !== normOrigin) return false;
              if (this.activeSessionCookies.get(origin) !== activeSession) return false;
              const authoritative = found.find((c) => c.name === COOKIE_SESSION && Boolean(c.value));
              if (!authoritative?.value) {
                this.clearAskedState(origin);
                return false;
              }
              if (!isSameAccountSession(activeSession, authoritative.value)) {
                this.clearAskedState(origin);
                this.pendingAccountSwitchRecheck.add(origin);
                this.pendingAuthRecheck.set(origin, cookies);
                return false;
              }
              return true;
            })
            .catch(() => {
              if (this.pendingSessionVerify.get(origin)?.seq === seq) {
                this.pendingSessionVerify.delete(origin);
              }
              if (
                !this.disposed &&
                (this.clearEpochs.get(origin) ?? 0) === epochAtEvent &&
                this.activeSessionCookies.get(origin) === activeSession
              ) {
                this.clearAskedState(origin);
              }
              return false;
            });
          this.pendingSessionVerify.set(origin, { seq, promise: verifyPromise });
          return;
        }
        // Coalesce auth cookie updates arriving mid-flight (e.g. rcc_csrf committing
        // while rcc_session triggered an active read or dialog wait) so the check reruns
        // once if the active run exits only due to missing auth cookies — or if a new
        // login session arrived after an explicit mid-flight logout.
        if (isSession && activeSession === undefined && this.clearedWhileInFlight.has(origin)) {
          this.pendingAccountSwitchRecheck.add(origin);
        }
        this.pendingAuthRecheck.set(origin, cookies);
        return;
      }
      void this.maybeBind(origin, cookies);
    });
  }

  async maybeBind(
    origin: string,
    cookiesOverride?: CookiesChangeEventLike,
  ): Promise<BindAttemptOutcome> {
    if (this.disposed) {
      return { status: 'failed' };
    }
    return this.runBindFlow(origin, {
      cookies: cookiesOverride ?? this.cookiesRef,
      manual: false,
    });
  }

  async triggerManualBind(
    cookiesOverride?: CookiesChangeEventLike,
  ): Promise<BindAttemptOutcome> {
    if (this.disposed) {
      return { status: 'untrusted' };
    }
    const origin = this.deps.getCurrentTrustedOrigin();
    if (!origin) {
      await this.deps.showMessageBox({
        type: 'info',
        title: tPcApp(this.locale, 'bind.manual.noOrigin.title'),
        message: tPcApp(this.locale, 'bind.manual.noOrigin.message'),
        buttons: [tPcApp(this.locale, 'common.ok')],
        defaultId: 0,
      });
      return { status: 'untrusted' };
    }
    return this.runBindFlow(origin, {
      cookies: cookiesOverride ?? this.cookiesRef,
      manual: true,
    });
  }

  private async runBindFlow(
    origin: string,
    opts: { cookies: CookiesChangeEventLike | null; manual: boolean },
  ): Promise<BindAttemptOutcome> {
    // §4.2 Single-flight invariant: check and mark BEFORE any await (especially cookies.get).
    if (this.disposed) {
      return { status: 'failed' };
    }
    if (this.inFlight.has(origin)) {
      return { status: 'in_flight' };
    }
    this.inFlight.add(origin);
    let outcome: BindAttemptOutcome = { status: 'failed' };
    try {
      let manualFlow = opts.manual;
      let retrying = false;
      let confirmedReplace = false;
      let boundAttemptSessionValue: string | null = null;
      let reusableKey: {
        origin: string;
        epoch: number;
        sessionValue: string;
        csrfValue: string;
        credential: BindCredential;
      } | null = null;
      let retainReusableOnExit = false;
      const revokeOwnedReusableKey = async (target: typeof reusableKey): Promise<void> => {
        if (target && target.credential.ownsKeyRow && target.credential.keyId) {
          await this.revokeMintedKey(origin, target.sessionValue, target.csrfValue, target.credential.keyId);
        }
      };
      try {
        while (true) {
        const epochAtAttempt = this.clearEpochs.get(origin) ?? 0;
        if (!this.isSessionStillActive(origin, epochAtAttempt)) {
          await revokeOwnedReusableKey(reusableKey);
          reusableKey = null;
          outcome = { status: 'failed' };
          return outcome;
        }
        try {
          if (!opts.cookies) {
            if ((manualFlow || retrying) && this.isSessionStillActive(origin, epochAtAttempt)) {
              await this.deps.showMessageBox({
                type: 'warning',
                title: tPcApp(this.locale, 'bind.manual.noCookies.title'),
                message: tPcApp(this.locale, 'bind.manual.noCookies.message'),
                buttons: [tPcApp(this.locale, 'common.ok')],
                defaultId: 0,
              });
            }
            await revokeOwnedReusableKey(reusableKey);
            reusableKey = null;
            outcome = { status: 'no_cookie' };
            return outcome;
          }

          const found = await opts.cookies.get({ url: origin, name: COOKIE_SESSION });
          const authoritative = found.find((c) => c.name === COOKIE_SESSION && Boolean(c.value));
          if (!authoritative || !authoritative.value) {
            if ((manualFlow || retrying) && this.isSessionStillActive(origin, epochAtAttempt)) {
              await this.deps.showMessageBox({
                type: 'info',
                title: tPcApp(this.locale, 'bind.manual.signIn.title'),
                message: tPcApp(this.locale, 'bind.manual.signIn.message', { origin }),
                buttons: [tPcApp(this.locale, 'common.ok')],
                defaultId: 0,
              });
            }
            await revokeOwnedReusableKey(reusableKey);
            reusableKey = null;
            outcome = { status: 'no_cookie' };
            return outcome;
          }

          const targetOrigin = tryNormalizeServerOrigin(origin) ?? origin;
          const priorSession = boundAttemptSessionValue ?? this.lastSessionCookies.get(origin) ?? null;
          if (priorSession !== null && !isSameAccountSession(priorSession, authoritative.value)) {
            this.askedThisLogin.delete(origin);
            this.askedSameOriginMismatchThisLogin.delete(origin);
            this.clearPersistedKeptBinding(targetOrigin);
            if (boundAttemptSessionValue !== null) {
              await revokeOwnedReusableKey(reusableKey);
              reusableKey = null;
              confirmedReplace = false;
              retrying = false;
              manualFlow = false;
            }
          }
          if (boundAttemptSessionValue === null || !isSameAccountSession(boundAttemptSessionValue, authoritative.value)) {
            boundAttemptSessionValue = authoritative.value;
          }
          this.activeSessionCookies.set(origin, authoritative.value);
          this.lastSessionCookies.set(origin, authoritative.value);

          const foundCsrf = await opts.cookies.get({ url: origin, name: COOKIE_CSRF });
          const authoritativeCsrf = foundCsrf.find((c) => c.name === COOKIE_CSRF && Boolean(c.value));
          if (!authoritativeCsrf || !authoritativeCsrf.value) {
            // Login sets rcc_session and rcc_csrf together, so Electron can emit rcc_session's
            // change event slightly before rcc_csrf lands (or an older session may lack it).
            // Avoid firing CSRF-rejected requests or poisoning askedThisLogin before rcc_csrf arrives.
            if ((manualFlow || retrying) && this.isSessionStillActive(origin, epochAtAttempt)) {
              await this.deps.showMessageBox({
                type: 'info',
                title: tPcApp(this.locale, 'bind.manual.signIn.title'),
                message: tPcApp(this.locale, 'bind.manual.signIn.message', { origin }),
                buttons: [tPcApp(this.locale, 'common.ok')],
                defaultId: 0,
              });
            }
            await revokeOwnedReusableKey(reusableKey);
            reusableKey = null;
            outcome = { status: 'no_csrf_cookie' };
            return outcome;
          }

          if (!this.isSessionStillActive(origin, epochAtAttempt)) {
            await revokeOwnedReusableKey(reusableKey);
            reusableKey = null;
            outcome = { status: 'failed' };
            return outcome;
          }

          const existing = readServerJsonOrNull(this.imcodesHome, {
            existsSync: this.checkExists,
            readFileSync: this.readFile,
          });

          if (existing && !confirmedReplace) {
            const existingOrigin = tryNormalizeServerOrigin(existing.workerUrl);
            let sameOriginMismatch = false;
            if (!manualFlow && !retrying && existingOrigin !== null && existingOrigin === targetOrigin) {
              const ownership = await this.probeServerBindingOwnership(
                origin,
                authoritative.value,
                authoritativeCsrf.value,
                existing.serverId,
              );
              if (!(await this.waitForActiveSession(origin, epochAtAttempt))) {
                await revokeOwnedReusableKey(reusableKey);
                reusableKey = null;
                outcome = { status: 'failed' };
                return outcome;
              }
              if (ownership !== 'unowned') {
                await revokeOwnedReusableKey(reusableKey);
                reusableKey = null;
                outcome = { status: 'kept_existing' };
                return outcome;
              }
              sameOriginMismatch = true;
            }
            const accountKey = extractJwtAccountSubject(authoritative.value) ?? 'unknown';
            const existingKey = sameOriginMismatch
              ? `${existingOrigin}#${existing.serverId.trim() || 'missing'}#${accountKey}`
              : (existingOrigin ?? existing.workerUrl);
            const alreadyAskedForTarget = sameOriginMismatch
              ? Boolean(this.askedSameOriginMismatchThisLogin.get(origin)?.has(existingKey))
              : this.askedThisLogin.has(origin);
            if (
              !manualFlow &&
              !retrying &&
              (alreadyAskedForTarget || this.hasPersistedKeptBinding(existingKey, targetOrigin))
            ) {
              await revokeOwnedReusableKey(reusableKey);
              reusableKey = null;
              outcome = { status: 'already_asked' };
              return outcome;
            }
            const clearEpochAtPrompt = this.clearEpochs.get(origin) ?? 0;
            const replace = await this.askReplaceBinding(existing, origin, { sameOriginMismatch });
            // Only record asked state if a logout (`removed: true`, non-overwrite) did not clear this login meanwhile.
            if ((this.clearEpochs.get(origin) ?? 0) === clearEpochAtPrompt) {
              if (sameOriginMismatch) {
                if (!replace) {
                  let set = this.askedSameOriginMismatchThisLogin.get(origin);
                  if (!set) {
                    set = new Set();
                    this.askedSameOriginMismatchThisLogin.set(origin, set);
                  }
                  set.add(existingKey);
                  this.recordPersistedKeptBinding(existingKey, targetOrigin);
                }
              } else {
                this.askedThisLogin.add(origin);
                if (!replace) {
                  this.recordPersistedKeptBinding(existingKey, targetOrigin);
                }
              }
            }
            if (!replace) {
              await revokeOwnedReusableKey(reusableKey);
              reusableKey = null;
              outcome = { status: 'kept_existing' };
              return outcome;
            }
            if (!this.isSessionStillActive(origin, epochAtAttempt)) {
              await revokeOwnedReusableKey(reusableKey);
              reusableKey = null;
              outcome = { status: 'failed' };
              return outcome;
            }
            confirmedReplace = true;
          }

          if (!this.isSessionStillActive(origin, epochAtAttempt)) {
            await revokeOwnedReusableKey(reusableKey);
            reusableKey = null;
            outcome = { status: 'failed' };
            return outcome;
          }

          const reusableForAttempt =
            reusableKey &&
            reusableKey.origin === targetOrigin &&
            reusableKey.epoch === epochAtAttempt &&
            isSameAccountSession(reusableKey.sessionValue, authoritative.value) &&
            isReusableCredentialValid(reusableKey.credential)
              ? reusableKey.credential
              : null;
          if (!reusableForAttempt && reusableKey) {
            await revokeOwnedReusableKey(reusableKey);
          }
          reusableKey = null;

          const bindResult = await this.performBindInternal(
            origin,
            authoritative.value,
            authoritativeCsrf.value,
            reusableForAttempt,
            () => this.isSessionStillActive(origin, epochAtAttempt),
            () => this.waitForActiveSession(origin, epochAtAttempt),
          );
          if (bindResult.aborted) {
            outcome = { status: 'failed' };
            return outcome;
          }
          if (bindResult.reusableKey) {
            const nextReusable = {
              origin: targetOrigin,
              epoch: epochAtAttempt,
              sessionValue: authoritative.value,
              csrfValue: authoritativeCsrf.value,
              credential: bindResult.reusableKey,
            };
            if (!this.isSessionStillActive(origin, epochAtAttempt)) {
              await revokeOwnedReusableKey(nextReusable);
              outcome = { status: 'failed', error: bindResult.error };
              return outcome;
            }
            reusableKey = nextReusable;
            throw bindResult.error;
          }
          this.askedSameOriginMismatchThisLogin.delete(origin);
          this.clearPersistedKeptBinding(targetOrigin);
          outcome = { status: 'bound' };
          return outcome;
        } catch (err) {
          const bindErr =
            err instanceof BindError
              ? err
              : new BindError('cli_failed_uncertain', err instanceof Error ? err.message : String(err), {
                  noNewKeyCreated: !reusableKey?.credential.ownsKeyRow,
                });
          if (!this.isSessionStillActive(origin, epochAtAttempt)) {
            await revokeOwnedReusableKey(reusableKey);
            reusableKey = null;
            outcome = { status: 'failed', error: bindErr };
            return outcome;
          }
          const action = await this.presentBindFailure(origin, bindErr, epochAtAttempt);
          if (action === 'retry' && this.isSessionStillActive(origin, epochAtAttempt)) {
            retrying = true;
            continue;
          }
          if (this.isSessionStillActive(origin, epochAtAttempt) && Boolean(bindErr.manualCommand)) {
            retainReusableOnExit = true;
          } else {
            await revokeOwnedReusableKey(reusableKey);
          }
          reusableKey = null;
          outcome = { status: 'failed', error: bindErr };
          return outcome;
        }
      }
      } finally {
        if (!retainReusableOnExit) {
          await revokeOwnedReusableKey(reusableKey);
          reusableKey = null;
        }
      }
    } finally {
      this.inFlight.delete(origin);
      this.clearedWhileInFlight.delete(origin);
      this.activeSessionCookies.delete(origin);
      this.pendingSessionVerify.delete(origin);
      const pendingCookies = this.pendingAuthRecheck.get(origin);
      this.pendingAuthRecheck.delete(origin);
      const hadAccountSwitch = this.pendingAccountSwitchRecheck.delete(origin);
      if (
        !this.disposed &&
        pendingCookies &&
        (hadAccountSwitch || outcome.status === 'no_cookie' || outcome.status === 'no_csrf_cookie')
      ) {
        const currentOrigin = this.deps.getCurrentTrustedOrigin();
        const normalizedCurrent = currentOrigin
          ? (tryNormalizeServerOrigin(currentOrigin) ?? currentOrigin)
          : null;
        const normalizedOrigin = tryNormalizeServerOrigin(origin) ?? origin;
        if (normalizedCurrent === normalizedOrigin) {
          void this.maybeBind(origin, pendingCookies);
        }
      }
    }
  }

  private async probeServerBindingOwnership(
    origin: string,
    sessionValue: string,
    csrfValue: string,
    serverId: string,
  ): Promise<ServerBindingOwnership> {
    const trimmedId = serverId.trim();
    if (!trimmedId) return 'unowned';

    const { requestOrigin, headers } = buildAuthenticatedCsrfHeaders(origin, sessionValue, csrfValue);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OWNERSHIP_PROBE_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(`${requestOrigin}${SERVER_LIST_ROUTE}`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (res.status !== 200) {
        return 'indeterminate';
      }
      const body = (await res.json()) as { servers?: unknown } | null;
      if (!body || typeof body !== 'object' || !Array.isArray(body.servers)) {
        return 'indeterminate';
      }
      const owned = body.servers.some((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const candidate = entry as { id?: unknown; isOwner?: unknown };
        return typeof candidate.id === 'string'
          && candidate.id.trim() === trimmedId
          && candidate.isOwner !== false;
      });
      return owned ? 'owned' : 'unowned';
    } catch {
      return 'indeterminate';
    } finally {
      clearTimeout(timer);
    }
  }

  private async askReplaceBinding(
    existing: ServerCredentials,
    targetOrigin: string,
    options?: { sameOriginMismatch?: boolean },
  ): Promise<boolean> {
    const sameOriginMismatch = options?.sameOriginMismatch === true;
    const { response } = await this.deps.showMessageBox({
      type: 'question',
      title: tPcApp(this.locale, sameOriginMismatch ? 'bind.replace.accountMismatch.title' : 'bind.replace.title'),
      message: tPcApp(this.locale, sameOriginMismatch ? 'bind.replace.accountMismatch.message' : 'bind.replace.message'),
      detail: tPcApp(
        this.locale,
        sameOriginMismatch ? 'bind.replace.accountMismatch.detail' : 'bind.replace.detail',
        {
          serverName: existing.serverName,
          workerUrl: existing.workerUrl,
          targetOrigin,
        },
      ),
      buttons: [
        tPcApp(this.locale, 'bind.replace.keep'),
        tPcApp(this.locale, 'bind.replace.replace'),
      ],
      defaultId: 0,
      cancelId: 0,
    });
    return response === 1;
  }

  /**
   * Unified execution path (§4.2 + §4.5): all three entry points (unbound auto-bind,
   * bound replace confirmation, and manual menu trigger) converge here.
   */
  async performBind(origin: string, sessionValue: string, csrfValue: string): Promise<void> {
    const res = await this.performBindInternal(origin, sessionValue, csrfValue, null);
    if (res.error) throw res.error;
  }

  private async performBindInternal(
    origin: string,
    sessionValue: string,
    csrfValue: string,
    reusableKey: BindCredential | null,
    isActive?: () => boolean,
    waitUntilSessionActive?: () => Promise<boolean>,
  ): Promise<{ aborted?: boolean; error?: BindError; reusableKey?: BindCredential }> {
    if (!sessionValue || !csrfValue) {
      throw new BindError('mint_key_unknown', 'Missing authentication cookies');
    }
    const ensureSessionReady = async (): Promise<boolean> => {
      if (waitUntilSessionActive) {
        return await waitUntilSessionActive();
      }
      return isActive ? isActive() : !this.disposed;
    };
    const host = this.getHostname();
    let ownedCredential: { keyId: string; released: boolean } | null =
      reusableKey?.ownsKeyRow && reusableKey.keyId
        ? { keyId: reusableKey.keyId, released: false }
        : null;
    const revokeOwnedIfStillHeld = async (): Promise<void> => {
      if (ownedCredential && !ownedCredential.released) {
        ownedCredential.released = true;
        await this.revokeMintedKey(origin, sessionValue, csrfValue, ownedCredential.keyId);
      }
    };
    const releaseOwnedTransfer = (): void => {
      if (ownedCredential) {
        ownedCredential.released = true;
      }
    };

    try {
      const { env: preparedEnv } = await ensureBundledTmuxEnv({
        platform: this.deps.platform,
        env: this.baseEnv,
        resourcesPath: this.deps.resourcesPath,
        existsSync: this.checkExists,
        probeSystemTmux: this.deps.probeSystemTmux,
      });
      if (!(await ensureSessionReady())) {
        return { aborted: true };
      }

      const credential =
        reusableKey ??
        (await this.acquireBindCredential(origin, sessionValue, csrfValue, host, ensureSessionReady));
      if (!credential) {
        return { aborted: true };
      }
      if (!ownedCredential && credential.ownsKeyRow && credential.keyId) {
        ownedCredential = { keyId: credential.keyId, released: false };
      }
      const apiKey = credential.secret;
      const keyId = credential.keyId;
      if (!(await ensureSessionReady())) {
        return { aborted: true };
      }
      const imcodesPath = resolveImcodesBinPath({
        platform: this.deps.platform,
        imcodesBinPath: this.deps.imcodesBinPath,
        resourcesPath: this.deps.resourcesPath,
        env: preparedEnv,
        existsSync: this.checkExists,
      });
      const explicitBinOverride = Boolean(this.deps.imcodesBinPath?.trim() || preparedEnv.IMCODES_BIN_PATH?.trim());

      const result = await this.runCli(
        imcodesPath,
        ['bind', `${origin}/bind/${apiKey}`, host, '--skip-controlled-node'],
        {
          env: preparedEnv,
          timeoutMs: this.cliTimeoutMs,
          platform: this.deps.platform,
          existsSync: this.checkExists,
          ...(this.deps.spawnRetryDelaysMs ? { retryDelaysMs: this.deps.spawnRetryDelaysMs } : {}),
          ...(this.deps.sleep ? { sleep: this.deps.sleep } : {}),
          ...(this.deps.spawnImpl ? { spawnImpl: this.deps.spawnImpl } : {}),
          ...(isActive ? { shouldAbort: () => !isActive() } : {}),
          ...(waitUntilSessionActive || isActive ? { waitBeforeLaunch: ensureSessionReady } : {}),
        },
      );
      if (result.abortedBeforeLaunch) {
        return { aborted: true };
      }

      if (result.status === 0 && !result.timedOut && !result.signal && !result.error) {
        try {
          const updated = readServerJsonOrNull(this.imcodesHome, {
            existsSync: this.checkExists,
            readFileSync: this.readFile,
          });
          const serverName = updated?.serverName ?? host;
          this.deps.onStateChanged?.({ reason: 'bind' });
          if (!this.disposed && (!isActive || isActive())) {
            this.deps.showNotification({
              title: tPcApp(this.locale, 'bind.success.title'),
              body: tPcApp(this.locale, 'bind.success.body', { serverName }),
            });
          }
        } finally {
          // On legacy servers where a one-time bind_only key was minted, await bounded cleanup after notifying.
          await revokeOwnedIfStillHeld();
        }
        return {};
      }

      const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
      const errorDetail = result.error
        ? errCode && !result.error.message.includes(errCode)
          ? `${result.error.message} (${errCode})`
          : result.error.message
        : '';
      const rawStderrText = (result.stderr || errorDetail).trim();
      const stderrText = redactBindSecret(rawStderrText, apiKey);
      const serverJsonPresent = serverJsonExistsOnDisk(this.imcodesHome, this.checkExists);
      const normalNonZeroExit =
        result.error == null &&
        typeof result.status === 'number' &&
        result.status !== 0 &&
        !result.timedOut &&
        result.signal === null;
      const deterministicNotCommitted = normalNonZeroExit && !serverJsonPresent;

      if (deterministicNotCommitted) {
        await revokeOwnedIfStillHeld();
        throw new BindError(
          'cli_failed_revoked',
          stderrText || `imcodes bind exited with status ${String(result.status)}`,
          { ...(keyId ? { keyId } : {}), stderr: stderrText },
        );
      }

      const preLaunchNotStarted = isConfirmedPreLaunchFailure(result);

      const uncertainReason = result.timedOut
        ? 'imcodes bind timed out before completion'
        : result.signal
          ? `imcodes bind terminated with signal ${result.signal}`
          : result.error != null || result.status === null
            ? `imcodes bind failed to execute cleanly (${errorDetail || 'no exit status'})`
            : `imcodes bind exited with status ${String(result.status)} after server.json appeared`;

      const manualCommand = formatManualBindCommand({
        platform: this.deps.platform,
        imcodesPath,
        explicitOverride: explicitBinOverride,
        env: preparedEnv,
        existsSync: this.checkExists,
        origin,
        apiKey,
        host,
      });
      const sessionActiveAtEnd = isActive ? isActive() : !this.disposed;
      const retainForManualOrRetry =
        credential.ownsKeyRow &&
        sessionActiveAtEnd &&
        (preLaunchNotStarted || Boolean(manualCommand));
      if (!retainForManualOrRetry) {
        await revokeOwnedIfStillHeld();
      } else {
        releaseOwnedTransfer();
      }

      const bindError = new BindError(
        'cli_failed_uncertain',
        stderrText ? `${uncertainReason}: ${stderrText}` : uncertainReason,
        {
          ...(keyId ? { keyId } : {}),
          ...(manualCommand ? { manualCommand } : {}),
          stderr: stderrText,
          retainedOwnedKey: retainForManualOrRetry,
          noNewKeyCreated: !credential.ownsKeyRow,
        },
      );

      if (preLaunchNotStarted) {
        if (!sessionActiveAtEnd) {
          return { aborted: true };
        }
        return { error: bindError, reusableKey: credential };
      }
      throw bindError;
    } finally {
      await revokeOwnedIfStillHeld();
    }
  }

  private async acquireBindCredential(
    origin: string,
    sessionValue: string,
    csrfValue: string,
    host: string,
    ensureSessionReady: () => Promise<boolean>,
  ): Promise<BindCredential | null> {
    if (!(await ensureSessionReady())) {
      return null;
    }
    const ephemeral = await this.tryMintEphemeralBindToken(origin, sessionValue, csrfValue);
    if (ephemeral) {
      return ephemeral;
    }
    if (!(await ensureSessionReady())) {
      return null;
    }
    const reused = await this.tryReuseExistingBindKey(
      origin,
      sessionValue,
      csrfValue,
      host,
      ensureSessionReady,
    );
    if (reused.status === 'aborted') {
      return null;
    }
    if (reused.status === 'credential') {
      return reused.credential;
    }
    if (!(await ensureSessionReady())) {
      return null;
    }
    const minted = await this.mintBindKey(origin, sessionValue, csrfValue, host);
    if (!(await ensureSessionReady())) {
      await this.revokeMintedKey(origin, sessionValue, csrfValue, minted.id);
      return null;
    }
    return { secret: minted.apiKey, keyId: minted.id, ownsKeyRow: true };
  }

  private async tryMintEphemeralBindToken(
    origin: string,
    sessionValue: string,
    csrfValue: string,
  ): Promise<BindCredential | null> {
    const route = getEphemeralBindTokenRoute();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.mintTimeoutMs);
    const { requestOrigin, headers } = buildAuthenticatedCsrfHeaders(
      origin,
      sessionValue,
      csrfValue,
      { 'content-type': 'application/json' },
    );
    let response: Response;
    try {
      response = await this.fetchImpl(`${requestOrigin}${route}`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: controller.signal,
      });
    } catch (err) {
      throw new BindError(
        'mint_key_unknown',
        err instanceof Error ? err.message : String(err),
        { noNewKeyCreated: true },
      );
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 404 || response.status === 405 || response.status === 501) {
      return null;
    }

    if (response.status === 429 || response.status >= 500) {
      throw new BindError(
        'mint_key_unknown',
        `Ephemeral bind token unavailable with HTTP ${response.status}`,
        { noNewKeyCreated: true },
      );
    }

    if (response.status !== 200 && response.status !== 201) {
      throw new BindError(
        'mint_key_rejected',
        `Ephemeral bind token rejected with HTTP ${response.status}`,
      );
    }

    const body = (await response.json().catch(() => null)) as
      | { token?: unknown; expiresAt?: unknown }
      | null;
    if (
      !body ||
      typeof body.token !== 'string' ||
      body.token.length === 0 ||
      /[\s/]/u.test(body.token)
    ) {
      throw new BindError(
        'mint_key_unknown',
        'Unexpected response shape from ephemeral bind token endpoint',
        { noNewKeyCreated: true },
      );
    }

    return {
      secret: body.token,
      ownsKeyRow: false,
      ...(typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
        ? { expiresAt: body.expiresAt }
        : {}),
    };
  }

  private async tryReuseExistingBindKey(
    origin: string,
    sessionValue: string,
    csrfValue: string,
    host: string,
    ensureSessionReady: () => Promise<boolean>,
  ): Promise<
    | { status: 'credential'; credential: BindCredential }
    | { status: 'no_reusable' }
    | { status: 'aborted' }
  > {
    const keysRoute = getUserApiKeysRoute();
    const bindOnlyScope = getApiKeyScopeBindOnly();
    const listController = new AbortController();
    const listTimer = setTimeout(() => listController.abort(), this.mintTimeoutMs);
    const { requestOrigin, headers } = buildAuthenticatedCsrfHeaders(origin, sessionValue, csrfValue);
    let listRes: Response;
    try {
      listRes = await this.fetchImpl(`${requestOrigin}${keysRoute}`, {
        method: 'GET',
        headers,
        signal: listController.signal,
      });
    } catch (err) {
      throw new BindError(
        'mint_key_unknown',
        err instanceof Error ? err.message : String(err),
        { noNewKeyCreated: true },
      );
    } finally {
      clearTimeout(listTimer);
    }

    if (listRes.status === 401 || listRes.status === 403) {
      throw new BindError(
        'mint_key_rejected',
        `API key listing rejected with HTTP ${listRes.status}`,
      );
    }
    if (listRes.status === 404 || listRes.status === 405 || listRes.status === 501) {
      return { status: 'no_reusable' };
    }
    if (listRes.status !== 200) {
      throw new BindError(
        'mint_key_unknown',
        `API key listing failed with HTTP ${listRes.status}`,
        { noNewKeyCreated: true },
      );
    }

    const listBody = (await listRes.json().catch(() => null)) as
      | { keys?: unknown }
      | null;
    if (!listBody || !Array.isArray(listBody.keys)) {
      throw new BindError(
        'mint_key_unknown',
        'Unexpected response shape from API key listing endpoint',
        { noNewKeyCreated: true },
      );
    }

    const now = Date.now();
    const preferredLabel = `PC App · ${host}`;
    const candidates = listBody.keys.filter((item): item is { id: string; label?: string | null } => {
      if (!item || typeof item !== 'object') return false;
      const k = item as Record<string, unknown>;
      if (typeof k.id !== 'string' || k.id.length === 0) return false;
      if (k.revokedAt) return false;
      if (k.graceExpiresAt != null && (typeof k.graceExpiresAt !== 'number' || k.graceExpiresAt <= now)) {
        return false;
      }
      if (k.canCopyBindCommand !== true) return false;
      if (k.scope !== undefined && k.scope !== bindOnlyScope) return false;
      return true;
    });
    const preferred = candidates.find((k) => k.label === preferredLabel);
    const orderedCandidates = preferred
      ? [preferred, ...candidates.filter((c) => c !== preferred)]
      : candidates;

    for (const candidate of orderedCandidates) {
      if (!(await ensureSessionReady())) {
        return { status: 'aborted' };
      }
      const credController = new AbortController();
      const credTimer = setTimeout(() => credController.abort(), this.mintTimeoutMs);
      let credRes: Response;
      try {
        credRes = await this.fetchImpl(
          `${requestOrigin}${keysRoute}/${encodeURIComponent(candidate.id)}/bind-credential`,
          {
            method: 'GET',
            headers,
            signal: credController.signal,
          },
        );
      } catch (err) {
        throw new BindError(
          'mint_key_unknown',
          err instanceof Error ? err.message : String(err),
          { noNewKeyCreated: true },
        );
      } finally {
        clearTimeout(credTimer);
      }

      if (credRes.status === 401) {
        throw new BindError(
          'mint_key_rejected',
          `Bind credential fetch rejected with HTTP ${credRes.status}`,
        );
      }
      if (credRes.status === 403 || credRes.status === 404 || credRes.status === 410) {
        continue;
      }
      if (credRes.status !== 200) {
        throw new BindError(
          'mint_key_unknown',
          `Bind credential fetch failed with HTTP ${credRes.status}`,
          { noNewKeyCreated: true },
        );
      }
      const credBody = (await credRes.json().catch(() => null)) as
        | { apiKey?: unknown }
        | null;
      if (
        !credBody ||
        typeof credBody.apiKey !== 'string' ||
        credBody.apiKey.length === 0 ||
        /[\s/]/u.test(credBody.apiKey)
      ) {
        throw new BindError(
          'mint_key_unknown',
          'Unexpected response shape from bind credential endpoint',
          { noNewKeyCreated: true },
        );
      }

      return {
        status: 'credential',
        credential: {
          secret: credBody.apiKey,
          keyId: candidate.id,
          ownsKeyRow: false,
        },
      };
    }

    return { status: 'no_reusable' };
  }

  private async mintBindKey(
    origin: string,
    sessionValue: string,
    csrfValue: string,
    host: string,
  ): Promise<{ id: string; apiKey: string }> {
    const bindOnlyScope = getApiKeyScopeBindOnly();
    const keysRoute = getUserApiKeysRoute();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.mintTimeoutMs);
    const { requestOrigin, headers } = buildAuthenticatedCsrfHeaders(
      origin,
      sessionValue,
      csrfValue,
      { 'content-type': 'application/json' },
    );
    let response: Response;
    try {
      response = await this.fetchImpl(`${requestOrigin}${keysRoute}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ label: `PC App · ${host}`, scope: bindOnlyScope }),
        signal: controller.signal,
      });
    } catch (err) {
      throw new BindError(
        'mint_key_unknown',
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      clearTimeout(timer);
    }

    if (response.status !== 201) {
      throw new BindError('mint_key_rejected', `Key creation rejected with HTTP ${response.status}`);
    }

    const body = (await response.json().catch(() => null)) as
      | { id?: unknown; apiKey?: unknown }
      | null;
    if (
      !body ||
      typeof body.id !== 'string' ||
      body.id.length === 0 ||
      typeof body.apiKey !== 'string' ||
      !body.apiKey.startsWith('deck_')
    ) {
      throw new BindError('mint_key_unknown', 'Unexpected response shape from key creation endpoint');
    }

    return { id: body.id, apiKey: body.apiKey };
  }

  private async revokeMintedKey(
    origin: string,
    sessionValue: string,
    csrfValue: string,
    keyId: string,
  ): Promise<void> {
    const controller = new AbortController();
    this.pendingRevokeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.mintTimeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    try {
      const keysRoute = getUserApiKeysRoute();
      const { requestOrigin, headers } = buildAuthenticatedCsrfHeaders(origin, sessionValue, csrfValue);
      await this.fetchImpl(`${requestOrigin}${keysRoute}/${encodeURIComponent(keyId)}`, {
        method: 'DELETE',
        headers,
        signal: controller.signal,
      });
    } catch {
      // Best-effort cleanup only; never retry or trigger another bind.
    } finally {
      clearTimeout(timer);
      this.pendingRevokeControllers.delete(controller);
    }
  }

  private resolveControlledNodeNote(origin: string): string | undefined {
    try {
      const nodeIdentity = this.deps.readControlledNodeIdentity?.() ?? null;
      if (!nodeIdentity) return undefined;
      const targetNorm = tryNormalizeServerOrigin(origin) ?? origin;
      const nodeNorm = tryNormalizeServerOrigin(nodeIdentity.serverUrl) ?? nodeIdentity.serverUrl;
      return tPcApp(
        this.locale,
        targetNorm === nodeNorm
          ? 'bind.failure.controlledNodeSameServer'
          : 'bind.failure.controlledNodeOtherServer',
        {
          nodeId: nodeIdentity.nodeId,
          serverUrl: nodeIdentity.serverUrl,
        },
      );
    } catch {
      return undefined;
    }
  }

  private async presentBindFailure(
    origin: string,
    err: BindError,
    epochAtAttempt: number,
  ): Promise<BindFailurePromptOutcome> {
    if (!this.isSessionStillActive(origin, epochAtAttempt)) {
      return 'close';
    }
    const manualCommand = err.manualCommand?.trim() || undefined;
    const manualHint = manualCommand
      ? tPcApp(this.locale, 'bind.failure.manualCommand', { command: manualCommand })
      : tPcApp(this.locale, 'bind.failure.manualFallback', { origin, host: this.getHostname() });
    const controlledNodeNote = this.resolveControlledNodeNote(origin);

    let severity: 'warning' | 'error';
    let title: string;
    let message: string;
    let checkNote: string | undefined;
    let errorText: string;

    if (err.kind === 'mint_key_unknown') {
      severity = 'warning';
      title = tPcApp(this.locale, 'bind.failure.uncertainTitle');
      message = tPcApp(
        this.locale,
        err.noNewKeyCreated
          ? 'bind.failure.mintUnknownNoNewKeyMessage'
          : 'bind.failure.mintUnknownMessage',
      );
      checkNote = tPcApp(
        this.locale,
        err.noNewKeyCreated
          ? 'bind.failure.mintUnknownCheckNoNewKey'
          : 'bind.failure.mintUnknownCheck',
        { origin },
      );
      errorText = err.message;
    } else if (err.kind === 'cli_failed_uncertain') {
      severity = 'warning';
      title = tPcApp(this.locale, 'bind.failure.uncertainTitle');
      message = tPcApp(
        this.locale,
        err.retainedOwnedKey
          ? 'bind.failure.cliUncertainMessage'
          : err.noNewKeyCreated
            ? 'bind.failure.cliUncertainNoNewKeyMessage'
            : 'bind.failure.cliUncertainCleanedUpMessage',
      );
      checkNote = tPcApp(
        this.locale,
        err.noNewKeyCreated
          ? 'bind.failure.cliUncertainCheckOnlineOnly'
          : 'bind.failure.cliUncertainCheck',
        { origin },
      );
      errorText = err.stderr || err.message;
    } else {
      severity = 'error';
      title = tPcApp(this.locale, 'bind.failure.failedTitle');
      message =
        err.kind === 'mint_key_rejected'
          ? tPcApp(this.locale, 'bind.failure.mintRejectedMessage', { error: err.message })
          : tPcApp(this.locale, 'bind.failure.cliFailedMessage');
      errorText = err.stderr || err.message;
    }

    if (this.deps.createPromptWindow) {
      try {
        return await openBindFailurePrompt(this.deps.createPromptWindow, {
          locale: this.locale,
          severity,
          title,
          message,
          checkNote,
          errorText,
          manualCommand,
          controlledNodeNote,
          writeClipboardText: this.deps.writeClipboardText,
          onRegisterCancel: (cancel) => {
            let set = this.activeFailurePromptCancels.get(origin);
            if (!set) {
              set = new Set();
              this.activeFailurePromptCancels.set(origin, set);
            }
            set.add(cancel);
            return () => {
              const current = this.activeFailurePromptCancels.get(origin);
              if (!current) return;
              current.delete(cancel);
              if (current.size === 0) {
                this.activeFailurePromptCancels.delete(origin);
              }
            };
          },
        });
      } catch {
        // Prompt window unavailable or failed to open; fall back to showMessageBox.
      }
    }

    if (!this.isSessionStillActive(origin, epochAtAttempt)) {
      return 'close';
    }

    await this.deps.showMessageBox({
      type: severity,
      title,
      message,
      detail: [errorText, checkNote, manualHint, controlledNodeNote].filter(Boolean).join('\n\n'),
      buttons: [tPcApp(this.locale, 'common.ok')],
      defaultId: 0,
    });
    return 'close';
  }

  async checkLaunchAgentOnStartup(): Promise<LaunchAgentIssue> {
    const check = inspectMacosLaunchAgentPlist({
      platform: this.deps.platform,
      plistPath: this.plistPath,
      locale: this.locale,
      existsSync: this.checkExists,
      readFileSync: this.readFile,
    });

    if (check.status !== 'missing_paths' && check.status !== 'invalid_plist') {
      return check;
    }

    const { response } = await this.deps.showMessageBox({
      type: 'warning',
      title: check.warningTitle ?? tPcApp(this.locale, 'launchAgent.prompt.fallbackTitle'),
      message: check.warningMessage ?? tPcApp(this.locale, 'launchAgent.prompt.fallbackMessage'),
      detail: check.warningDetail,
      buttons: [
        tPcApp(this.locale, 'launchAgent.prompt.later'),
        tPcApp(this.locale, 'launchAgent.prompt.rebindNow'),
      ],
      defaultId: 1,
      cancelId: 0,
    });

    if (response === 1) {
      check.rebindRequested = true;
      await this.triggerManualBind();
    } else {
      check.rebindRequested = false;
    }
    return check;
  }
}
