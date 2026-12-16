import { execFile, spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, lstatSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 as pathWin32 } from 'node:path';
import { openOrQueueMacosPermissionOnboarding } from '../node/macos-privacy-settings.js';
import { CONTROLLED_NODE_ABI_EDGE } from '../../shared/controlled-node-abi.js';
import { CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV } from '../../shared/controlled-node-install.js';
import {
  CONTROLLED_NODE_ARCH_ARM64,
  CONTROLLED_NODE_ARCH_ARMV7,
  CONTROLLED_NODE_ARCH_X64,
  CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL,
  CONTROLLED_NODE_INSTALL_COMMAND_PATH,
  CONTROLLED_NODE_OS_LINUX,
  CONTROLLED_NODE_OS_MAC,
  CONTROLLED_NODE_OS_WIN,
  type ControlledNodeArtifactPair,
} from '../../shared/controlled-node-artifacts.js';
import {
  CONTROLLED_NODE_PUBLIC_IDENTITY_FILE,
  parseControlledNodePublicIdentity,
  type ControlledNodePublicIdentity,
} from '../../shared/controlled-node-identity.js';
import { resolveRemoteDesktopSessionProfile } from '../../shared/remote-desktop-platform.js';
import { resolvePosixDaemonServicePaths } from '../util/posix-daemon-service.js';
import { isScopedImcodesHome, resolveImcodesHome } from '../util/windows-daemon-lock.js';

const EXPECTED_USER_ID_HEADER = 'X-IMCodes-Expected-User-Id';
const INSTALL_CODE_RE = /^[0-9A-HJKMNPQRSTVWXYZ]{12}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MAX_PUBLIC_IDENTITY_BYTES = 4096;
const MAX_API_JSON_BYTES = 1024 * 1024;
const MAX_SCRIPT_BYTES = 256 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const SUDO_PROBE_TIMEOUT_MS = 15_000;
const SUDO = '/usr/bin/sudo';
const OSASCRIPT = '/usr/bin/osascript';

export type BindControlledNodeOutcome =
  | { status: 'installed'; os: string; arch: string }
  | { status: 'already_registered'; nodeId: string }
  | { status: 'linked_existing'; nodeId: string }
  | { status: 'updated_existing'; nodeId: string }
  | { status: 'skipped'; reason: 'opt_out' | 'scoped' | 'unsupported_platform' }
  | { status: 'failed'; reason: string; installCommand?: string };

export type BindControlledNodeAdminOutcome = 'ok' | 'admin_required' | 'declined' | 'failed';

export type BindControlledNodeCommandRunner = (
  file: string,
  args: readonly string[],
  options: {
    timeoutMs: number;
    interactive?: boolean;
    extraEnv?: Record<string, string>;
  },
) => Promise<void>;

export interface InstallLocalControlledNodeInput {
  workerUrl: string;
  apiKey: string;
  serverId: string;
  isRebind: boolean;
  force?: boolean;
  skipControlledNode?: boolean;
  withRemoteDesktop?: boolean;
}

export interface InstallLocalControlledNodeDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  tempRoot?: string;
  identityPaths?: readonly string[];
  httpTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  runCommand?: BindControlledNodeCommandRunner;
  isRoot?: () => boolean;
  isInteractiveTty?: () => boolean;
  isScoped?: () => boolean;
  log?: (line: string) => void;
  warn?: (line: string) => void;
  openMacosPermissionOnboarding?: () => Promise<void> | void;
}

interface MachineListRecord {
  serverId?: unknown;
  nodeId?: unknown;
  hostServerId?: unknown;
  accessRole?: unknown;
  capabilities?: unknown;
}

class BoundedResponseError extends Error {
  constructor(
    readonly code: 'http_error' | 'redirected' | 'untrusted_response_origin' | 'payload_too_large' | 'timeout' | 'fetch_error' | 'invalid_json',
    readonly httpStatus?: number,
    readonly bodyBytes?: Buffer,
  ) {
    super(code);
  }
}

/** Resolve the canonical controlled-node edge target for this host, or null if unsupported. */
export function resolveBindControlledNodeTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ControlledNodeArtifactPair | null {
  if (platform === 'linux' && arch === 'x64') {
    return { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_X64 };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_ARM64 };
  }
  if (platform === 'linux' && (arch === 'arm' || arch === 'armv7')) {
    return { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_ARMV7 };
  }
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return { os: CONTROLLED_NODE_OS_MAC, arch: CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL };
  }
  if (platform === 'win32' && arch === 'x64') {
    return { os: CONTROLLED_NODE_OS_WIN, arch: CONTROLLED_NODE_ARCH_X64 };
  }
  return null;
}

/** Default machine-wide public-identity candidate paths written by imcodes-edge. */
export function defaultControlledNodeIdentityPaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    return [
      `/etc/imcodes/node/${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`,
      `/Library/Application Support/imcodes/${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`,
      `/Library/Application Support/imcodes-node/${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`,
    ];
  }
  if (platform === 'win32') {
    const programData = env.ProgramData && env.ProgramData.trim() ? env.ProgramData.trim() : 'C:\\ProgramData';
    return [
      `${programData}\\IM.codes\\node\\${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`,
      `${programData}\\imcodes\\${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`,
      `${programData}\\imcodes-node\\${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`,
    ];
  }
  return [
    `/etc/imcodes/node/${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`,
    `/var/lib/imcodes-node/${CONTROLLED_NODE_PUBLIC_IDENTITY_FILE}`,
  ];
}

/** Read and validate non-sensitive controlled-node public identity without following symlinks. */
export function readControlledNodePublicIdentity(
  candidatePaths: readonly string[],
): ControlledNodePublicIdentity | null {
  for (const filePath of candidatePaths) {
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_PUBLIC_IDENTITY_BYTES) {
        continue;
      }
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      const identity = parseControlledNodePublicIdentity(parsed);
      if (identity) return identity;
    } catch {
      continue;
    }
  }
  return null;
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function validateTrustedServerOrigin(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) return null;
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new BoundedResponseError('timeout'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new BoundedResponseError('timeout'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(signal.aborted ? new BoundedResponseError('timeout') : err);
      },
    );
  });
}

async function readResponseBytesBounded(
  res: Response,
  ctrl: AbortController,
  maxBytes: number,
): Promise<Buffer> {
  const contentLengthHeader = res.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      ctrl.abort();
      throw new BoundedResponseError('payload_too_large');
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const step = await raceWithAbort(reader.read(), ctrl.signal);
        if (step.done) break;
        const chunk = step.value;
        if (!chunk || chunk.byteLength === 0) continue;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          ctrl.abort();
          throw new BoundedResponseError('payload_too_large');
        }
        chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
      return Buffer.concat(chunks, totalBytes);
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
  }

  const rawBuf = Buffer.from(await raceWithAbort(res.arrayBuffer(), ctrl.signal));
  if (rawBuf.byteLength > maxBytes) {
    ctrl.abort();
    throw new BoundedResponseError('payload_too_large');
  }
  return rawBuf;
}

/** Execute an HTTP request with an end-to-end deadline covering both headers and bounded body read. */
async function fetchBoundedBytes(
  fetchImpl: typeof fetch,
  expectedOrigin: string,
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; maxBytes: number; allowErrorBody?: boolean },
): Promise<Buffer> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), options.timeoutMs);
  try {
    const res = await raceWithAbort(
      fetchImpl(url, { ...init, redirect: 'error', signal: ctrl.signal }),
      ctrl.signal,
    );
    if (res.redirected) {
      await res.body?.cancel?.().catch(() => {});
      throw new BoundedResponseError('redirected', res.status);
    }
    const responseOrigin = res.url ? validateTrustedServerOrigin(res.url) : expectedOrigin;
    if (!responseOrigin || responseOrigin !== expectedOrigin) {
      await res.body?.cancel?.().catch(() => {});
      throw new BoundedResponseError('untrusted_response_origin', res.status);
    }
    const body = await readResponseBytesBounded(res, ctrl, options.maxBytes);
    if (!res.ok) {
      throw new BoundedResponseError(
        'http_error',
        res.status,
        options.allowErrorBody ? body : undefined,
      );
    }
    return body;
  } catch (err) {
    if (err instanceof BoundedResponseError) throw err;
    if (ctrl.signal.aborted) throw new BoundedResponseError('timeout');
    throw new BoundedResponseError('fetch_error');
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBoundedJson<T>(
  fetchImpl: typeof fetch,
  expectedOrigin: string,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  allowErrorBody = false,
): Promise<T> {
  const bytes = await fetchBoundedBytes(fetchImpl, expectedOrigin, url, init, {
    timeoutMs,
    maxBytes: MAX_API_JSON_BYTES,
    allowErrorBody,
  });
  try {
    return JSON.parse(bytes.toString('utf8')) as T;
  } catch {
    throw new BoundedResponseError('invalid_json');
  }
}

function windowsPowerShellExe(env: NodeJS.ProcessEnv = process.env): string {
  const sysRoot = env.SystemRoot && env.SystemRoot.trim() ? env.SystemRoot.trim() : 'C:\\Windows';
  return pathWin32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

const defaultRunCommand: BindControlledNodeCommandRunner = (file, args, options) => {
  const env = options.extraEnv ? { ...process.env, ...options.extraEnv } : process.env;
  if (options.interactive) {
    return new Promise((resolve, reject) => {
      const child = spawn(file, [...args], { stdio: 'inherit', env });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(Object.assign(new Error('installer_timeout'), { code: 'ETIMEDOUT' }));
      }, options.timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(Object.assign(new Error(`command exited with code ${code ?? 'null'}`), { exitCode: code, signal }));
      });
    });
  }
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        ...(process.platform === 'win32' && !options.interactive ? { windowsHide: true } : {}),
        env,
      },
      (error, _stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr: String(stderr ?? '') }));
        else resolve();
      },
    );
  });
};

function isElevationDeclinedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { message?: unknown; stderr?: unknown; exitCode?: unknown; status?: unknown; signal?: unknown };
  if (err.signal === 'SIGINT' || err.exitCode === 130 || err.status === 130) return true;
  const text = `${String(err.message ?? '')} ${String(err.stderr ?? '')}`;
  return /1223|canceled by the user|cancelled by the user|\(-128\)|User canceled|incorrect password attempt/i.test(text);
}

function isCommandNotFoundError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT');
}

/** Execute a verified controlled-node install script with platform-appropriate privilege escalation. */
export async function runBindControlledNodeScript(input: {
  platform: NodeJS.Platform;
  scriptPath: string;
  withRemoteDesktop: boolean;
  isRoot: boolean;
  isInteractiveTty: boolean;
  env: NodeJS.ProcessEnv;
  runCommand: BindControlledNodeCommandRunner;
}): Promise<BindControlledNodeAdminOutcome> {
  const { platform, scriptPath, withRemoteDesktop, isRoot, isInteractiveTty, env, runCommand } = input;

  if (platform === 'win32') {
    if (scriptPath.includes('"') || scriptPath.includes('\r') || scriptPath.includes('\n')) {
      return 'failed';
    }
    const psExe = windowsPowerShellExe(env);
    if (isRoot) {
      try {
        const rootArgs = isInteractiveTty
          ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-ImcodesNonInteractive']
          : ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-ImcodesNonInteractive'];
        await runCommand(
          psExe,
          rootArgs,
          { timeoutMs: INSTALL_TIMEOUT_MS, interactive: isInteractiveTty },
        );
        return 'ok';
      } catch (error) {
        return isElevationDeclinedError(error) ? 'declined' : 'failed';
      }
    }
    // Wait for elevated child completion via RunAs -PassThru -Wait instead of returning detached.
    // When invoked non-interactively (e.g. from PC App), hide both the outer and UAC-elevated shells.
    const hiddenArg = isInteractiveTty ? '' : ' -NonInteractive -WindowStyle Hidden';
    const hiddenStartProc = isInteractiveTty ? '' : ' -WindowStyle Hidden';
    const launcherScript = [
      '$ErrorActionPreference = "Stop"',
      '$ps = $env:IMCODES_POWERSHELL_EXE',
      '$script = $env:IMCODES_NODE_INSTALL_SCRIPT',
      'if ([string]::IsNullOrWhiteSpace($ps) -or [string]::IsNullOrWhiteSpace($script)) { exit 2 }',
      'if (-not (Test-Path -LiteralPath $script)) { exit 2 }',
      `$argLine = '-NoProfile${hiddenArg} -ExecutionPolicy Bypass -File "' + $script + '" -ImcodesNonInteractive'`,
      `$p = Start-Process -FilePath $ps -ArgumentList $argLine -Verb RunAs${hiddenStartProc} -PassThru -Wait`,
      'if (-not $p) { exit 1 }',
      'exit $p.ExitCode',
    ].join('; ');
    const encoded = Buffer.from(launcherScript, 'utf16le').toString('base64');
    const outerArgs = isInteractiveTty
      ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
      : ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded];
    try {
      await runCommand(psExe, outerArgs, {
        timeoutMs: INSTALL_TIMEOUT_MS,
        extraEnv: {
          IMCODES_POWERSHELL_EXE: psExe,
          IMCODES_NODE_INSTALL_SCRIPT: scriptPath,
        },
      });
      return 'ok';
    } catch (error) {
      return isElevationDeclinedError(error) ? 'declined' : 'failed';
    }
  }

  const forwardLinuxRd = platform === 'linux' && withRemoteDesktop;
  const skipInnerOnboardingOnMac = platform === 'darwin';
  const directEnv = {
    ...(forwardLinuxRd ? { IMCODES_INSTALL_REMOTE_DESKTOP: '1' } : {}),
    ...(skipInnerOnboardingOnMac ? { [CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV]: '1' } : {}),
  };
  const inlineEnv = [
    ...(forwardLinuxRd ? ['IMCODES_INSTALL_REMOTE_DESKTOP=1'] : []),
    ...(skipInnerOnboardingOnMac ? [`${CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV}=1`] : []),
  ];
  // Run env assignment inside /bin/sh -c after sudo's env_reset so sudoers without SETENV still forwards it.
  const buildPosixSudoArgs = (nonInteractive: boolean): string[] => {
    const prefix = nonInteractive ? ['-n'] : [];
    if (inlineEnv.length > 0) {
      return [...prefix, '/bin/sh', '-c', `${inlineEnv.join(' ')} exec /bin/sh "$1"`, '_', scriptPath];
    }
    return [...prefix, '/bin/sh', scriptPath];
  };

  if (isRoot) {
    try {
      await runCommand('/bin/sh', [scriptPath], {
        timeoutMs: INSTALL_TIMEOUT_MS,
        interactive: isInteractiveTty,
        ...(Object.keys(directEnv).length > 0 ? { extraEnv: directEnv } : {}),
      });
      return 'ok';
    } catch (error) {
      return isElevationDeclinedError(error) ? 'declined' : 'failed';
    }
  }

  if (isInteractiveTty) {
    try {
      await runCommand(SUDO, buildPosixSudoArgs(false), {
        timeoutMs: INSTALL_TIMEOUT_MS,
        interactive: true,
      });
      return 'ok';
    } catch (error) {
      // Only fall back to osascript when /usr/bin/sudo itself does not exist (never executed).
      if (!(platform === 'darwin' && isCommandNotFoundError(error))) {
        return isElevationDeclinedError(error) ? 'declined' : 'failed';
      }
    }
  }

  const passwordless = await runCommand(SUDO, ['-n', 'true'], { timeoutMs: SUDO_PROBE_TIMEOUT_MS })
    .then(() => true, () => false);
  if (passwordless) {
    try {
      await runCommand(SUDO, buildPosixSudoArgs(true), { timeoutMs: INSTALL_TIMEOUT_MS });
      return 'ok';
    } catch (error) {
      return isElevationDeclinedError(error) ? 'declined' : 'failed';
    }
  }

  if (platform === 'darwin') {
    try {
      await runCommand(
        OSASCRIPT,
        [
          '-e', 'on run argv',
          '-e', `do shell script "${CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV}=1 /bin/sh " & quoted form of (item 1 of argv) with administrator privileges`,
          '-e', 'end run',
          scriptPath,
        ],
        { timeoutMs: INSTALL_TIMEOUT_MS },
      );
      return 'ok';
    } catch (error) {
      return isElevationDeclinedError(error) ? 'declined' : 'failed';
    }
  }

  return 'admin_required';
}

function extractServerErrorCode(error: unknown, fallbackPrefix: string): string {
  if (!(error instanceof BoundedResponseError)) return `${fallbackPrefix}_fetch_error`;
  if (error.code !== 'http_error') return `${fallbackPrefix}_${error.code}`;
  if (error.bodyBytes) {
    try {
      const parsed = JSON.parse(error.bodyBytes.toString('utf8')) as { error?: unknown } | null;
      if (typeof parsed?.error === 'string' && parsed.error) return parsed.error;
    } catch { /* ignore */ }
  }
  return `${fallbackPrefix}_http_${error.httpStatus}`;
}

/**
 * Automatically register, link, and install the local controlled node (`imcodes-edge`)
 * during `imcodes bind`. Never throws or aborts the daemon bind on failure.
 */
export async function installLocalControlledNodeOnBind(
  input: InstallLocalControlledNodeInput,
  deps: InstallLocalControlledNodeDeps = {},
): Promise<BindControlledNodeOutcome> {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  const httpTimeoutMs = deps.httpTimeoutMs ?? HTTP_TIMEOUT_MS;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const isRoot = deps.isRoot ?? (() => typeof process.getuid === 'function' && process.getuid() === 0);
  const isInteractiveTty = deps.isInteractiveTty ?? (() => Boolean(process.stdin.isTTY && process.stdout.isTTY));
  const isScoped = deps.isScoped ?? (() => (
    isScopedImcodesHome(resolveImcodesHome({ env }), env)
    || ((platform === 'linux' || platform === 'darwin') && resolvePosixDaemonServicePaths(env).scoped)
  ));
  const log = deps.log ?? ((line: string) => console.log(line));
  const warn = deps.warn ?? ((line: string) => console.warn(line));

  if (input.skipControlledNode) {
    log('Skipped local controlled-node setup (--skip-controlled-node).');
    return { status: 'skipped', reason: 'opt_out' };
  }

  if (isScoped()) {
    log('Scoped daemon: skipped local controlled-node setup to preserve default-instance isolation.');
    return { status: 'skipped', reason: 'scoped' };
  }

  const target = resolveBindControlledNodeTarget(platform, arch);
  if (!target) {
    log(`Local controlled-node auto-setup is not supported on ${platform}/${arch}; skipped.`);
    return { status: 'skipped', reason: 'unsupported_platform' };
  }

  const triggerMacosOnboarding = async (): Promise<void> => {
    if (target.os !== CONTROLLED_NODE_OS_MAC || isScoped()) return;
    try {
      if (deps.openMacosPermissionOnboarding) {
        await deps.openMacosPermissionOnboarding();
      } else if (!deps.runCommand) {
        await openOrQueueMacosPermissionOnboarding({ platform, env });
      }
    } catch {
      // Best-effort post-bind permission onboarding; never fail bind.
    }
  };

  const origin = validateTrustedServerOrigin(input.workerUrl);
  if (!origin) {
    warn('Warning: skipped automatic controlled-node setup (server URL must use HTTPS or loopback HTTP).');
    return { status: 'failed', reason: 'invalid_server_url_protocol' };
  }

  let userId = '';
  try {
    const meJson = await fetchBoundedJson<{ id?: unknown }>(
      fetchImpl,
      origin,
      `${origin}/api/auth/user/me`,
      { method: 'GET', headers: { Authorization: `Bearer ${input.apiKey}` } },
      httpTimeoutMs,
    );
    userId = typeof meJson?.id === 'string' ? meJson.id.trim() : '';
    if (!userId) {
      warn(`Warning: controlled-node setup could not determine account ID. You can install it later from ${origin}.`);
      return { status: 'failed', reason: 'user_me_missing_id' };
    }
  } catch (error) {
    const reason = error instanceof BoundedResponseError
      ? (error.code === 'http_error' ? `user_me_http_${error.httpStatus}` : `user_me_${error.code}`)
      : 'user_me_fetch_error';
    warn(`Warning: failed to verify account identity for controlled-node setup (${reason}). You can install it later from ${origin}.`);
    return { status: 'failed', reason };
  }

  const identityPaths = deps.identityPaths ?? defaultControlledNodeIdentityPaths(platform, env);
  const existingIdentity = readControlledNodePublicIdentity(identityPaths);
  if (existingIdentity && existingIdentity.serverUrl === origin) {
    let machinesPayload: { machines?: unknown };
    try {
      machinesPayload = await fetchBoundedJson<{ machines?: unknown }>(
        fetchImpl,
        origin,
        `${origin}/api/machines`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${input.apiKey}`,
            [EXPECTED_USER_ID_HEADER]: userId,
          },
        },
        httpTimeoutMs,
      );
    } catch (error) {
      const reason = error instanceof BoundedResponseError
        ? (error.code === 'http_error' ? `machines_http_${error.httpStatus}` : `machines_${error.code}`)
        : 'machines_fetch_error';
      warn(`Warning: could not verify whether local controlled node ${existingIdentity.nodeId} belongs to this account (${reason}). Daemon bind remains active; verify ownership in ${origin}.`);
      return { status: 'failed', reason };
    }

    const machines = Array.isArray(machinesPayload?.machines)
      ? (machinesPayload.machines as MachineListRecord[])
      : [];
    const matched = machines.find((m) => typeof m?.nodeId === 'string' && m.nodeId.trim() === existingIdentity.nodeId);
    if (!matched || matched.accessRole !== 'owner') {
      const reason = matched ? 'ownership_conflict' : 'node_not_owned_or_missing';
      warn(`Warning: local controlled node ${existingIdentity.nodeId} on ${origin} is not owned by this account (it may belong to another account or have been removed). Daemon bind remains active; inspect Managed Devices on ${origin} or remove the local node enrollment manually before re-enrolling.`);
      return { status: 'failed', reason };
    }

    const linkedHost = typeof matched.hostServerId === 'string' && matched.hostServerId.trim()
      ? matched.hostServerId.trim()
      : null;
    if (linkedHost && linkedHost !== input.serverId && !input.force) {
      warn(`Warning: local controlled node ${existingIdentity.nodeId} is already linked to another daemon (${linkedHost}). Re-run with --force to re-link it to ${input.serverId}, or update the link in ${origin}.`);
      return { status: 'failed', reason: 'host_server_mismatch' };
    }

    // Non-force path preserves the existing controlled node's identity (`nodeId` / `serverId`):
    // link via POST /api/machines/host-link and/or trigger RD setup in-place via
    // POST /api/machines/:serverId/remote-desktop-worker without redeeming a replacement ticket.
    if (!input.force) {
      const matchedServerId = typeof matched.serverId === 'string' ? matched.serverId.trim() : '';
      if (!matchedServerId) {
        warn(`Warning: local controlled node ${existingIdentity.nodeId} record on ${origin} omitted serverId. Daemon bind remains active; verify Managed Devices in ${origin}.`);
        return { status: 'failed', reason: 'missing_machine_server_id' };
      }

      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${input.apiKey}`,
        [EXPECTED_USER_ID_HEADER]: userId,
      };
      let linkedNow = false;
      if (linkedHost !== input.serverId) {
        try {
          await fetchBoundedJson<{ ok?: unknown }>(
            fetchImpl,
            origin,
            `${origin}/api/machines/host-link?serverId=${encodeURIComponent(matchedServerId)}`,
            {
              method: 'POST',
              headers: authHeaders,
              body: JSON.stringify({ hostServerId: input.serverId }),
            },
            httpTimeoutMs,
            true,
          );
          linkedNow = true;
          log(`Linked existing controlled node ${existingIdentity.nodeId} to daemon ${input.serverId} (node identity preserved).`);
        } catch (error) {
          const reason = extractServerErrorCode(error, 'host_link');
          warn(`Warning: could not link existing controlled node ${existingIdentity.nodeId} to daemon ${input.serverId} (${reason}). Daemon bind remains active; adjust the host link in ${origin}.`);
          return { status: 'failed', reason };
        }
      }

      const hasRd = Array.isArray(matched.capabilities)
        && resolveRemoteDesktopSessionProfile(
          matched.capabilities.filter((item): item is string => typeof item === 'string'),
        ) !== null;
      const rdNeeded = (platform === 'linux' ? Boolean(input.withRemoteDesktop) : true) && !hasRd;
      if (!rdNeeded) {
        if (linkedNow) {
          return { status: 'linked_existing', nodeId: existingIdentity.nodeId };
        }
        log(`Local controlled node ${existingIdentity.nodeId} is already registered and linked to this daemon on ${origin} (pass --force to reinstall/re-link).`);
        return { status: 'already_registered', nodeId: existingIdentity.nodeId };
      }

      try {
        await fetchBoundedJson<{ ok?: unknown }>(
          fetchImpl,
          origin,
          `${origin}/api/machines/${encodeURIComponent(matchedServerId)}/remote-desktop-worker`,
          {
            method: 'POST',
            headers: authHeaders,
          },
          httpTimeoutMs,
          true,
        );
        log(`Requested remote desktop setup on existing controlled node ${existingIdentity.nodeId} (node identity preserved).`);
        await triggerMacosOnboarding();
        return { status: 'updated_existing', nodeId: existingIdentity.nodeId };
      } catch (error) {
        const reason = extractServerErrorCode(error, 'remote_desktop_worker');
        if (reason === 'node_update_pending') {
          let upgradeRequested = false;
          try {
            await fetchBoundedJson<{ ok?: unknown }>(
              fetchImpl,
              origin,
              `${origin}/api/machines/${encodeURIComponent(matchedServerId)}/upgrade`,
              {
                method: 'POST',
                headers: authHeaders,
              },
              httpTimeoutMs,
              true,
            );
            upgradeRequested = true;
          } catch { /* best-effort upgrade trigger */ }
          warn(
            upgradeRequested
              ? `Warning: controlled node ${existingIdentity.nodeId} requires an update before enabling remote desktop; an upgrade has been requested while preserving its identity.`
              : `Warning: controlled node ${existingIdentity.nodeId} requires an update before enabling remote desktop. Trigger an upgrade in ${origin}.`,
          );
          return { status: 'failed', reason };
        }
        warn(`Warning: controlled node ${existingIdentity.nodeId} is linked to this daemon, but remote desktop setup could not be started (${reason}). Verify the node is online or configure remote desktop in ${origin}.`);
        return { status: 'failed', reason };
      }
    }
  }

  log(`Setting up local controlled node (${target.os}/${target.arch})...`);

  let installCode = '';
  let expectedSha256 = '';
  let installCommand: string | undefined;
  const includeLinuxRdTicketFlag = target.os === CONTROLLED_NODE_OS_LINUX
    && target.arch === CONTROLLED_NODE_ARCH_X64
    && input.withRemoteDesktop === true;
  const mintTicket = (withRemoteDesktopFlag: boolean) => fetchBoundedJson<{
    installCode?: unknown;
    installScriptSha256?: unknown;
    installCommand?: unknown;
  }>(
    fetchImpl,
    origin,
    `${origin}/api/enroll/v2/ticket`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${input.apiKey}`,
        [EXPECTED_USER_ID_HEADER]: userId,
      },
      body: JSON.stringify({
        version: 2,
        os: target.os,
        arch: target.arch,
        abiProfile: CONTROLLED_NODE_ABI_EDGE,
        delivery: 'install_command',
        hostServerId: input.serverId,
        ...(withRemoteDesktopFlag ? { withRemoteDesktop: true } : {}),
      }),
    },
    httpTimeoutMs,
    true,
  );
  try {
    let minted: {
      installCode?: unknown;
      installScriptSha256?: unknown;
      installCommand?: unknown;
    };
    try {
      minted = await mintTicket(includeLinuxRdTicketFlag);
    } catch (err) {
      // Backward compatibility: older servers reject unknown `withRemoteDesktop` in strict TICKET_BODY with HTTP 400.
      // Retry once without `withRemoteDesktop`; `runBindControlledNodeScript` still forwards IMCODES_INSTALL_REMOTE_DESKTOP=1.
      if (
        includeLinuxRdTicketFlag
        && err instanceof BoundedResponseError
        && err.code === 'http_error'
        && err.httpStatus === 400
      ) {
        minted = await mintTicket(false);
      } else {
        throw err;
      }
    }
    installCode = typeof minted?.installCode === 'string' ? minted.installCode.trim() : '';
    expectedSha256 = typeof minted?.installScriptSha256 === 'string' ? minted.installScriptSha256.trim().toLowerCase() : '';
    installCommand = typeof minted?.installCommand === 'string' && minted.installCommand.trim()
      ? minted.installCommand.trim()
      : undefined;
    if (!INSTALL_CODE_RE.test(installCode) || !SHA256_HEX_RE.test(expectedSha256)) {
      warn(`Warning: server returned an incomplete controlled-node enrollment ticket. You can install it manually from ${origin}.`);
      return { status: 'failed', reason: 'invalid_ticket_response', ...(installCommand ? { installCommand } : {}) };
    }
  } catch (error) {
    const reason = extractServerErrorCode(error, 'ticket');
    warn(`Warning: controlled-node auto-install skipped (${reason}). You can install it later from ${origin}.`);
    return { status: 'failed', reason };
  }

  let scriptBytes: Buffer;
  try {
    const scriptUrl = new URL(`${CONTROLLED_NODE_INSTALL_COMMAND_PATH}/${installCode}`, origin);
    const trustedScriptOrigin = validateTrustedServerOrigin(scriptUrl.toString());
    if (!trustedScriptOrigin || trustedScriptOrigin !== origin) {
      warn(`Warning: refused untrusted controlled-node installer URL.${installCommand ? ` Manual fallback: ${installCommand}` : ''}`);
      return { status: 'failed', reason: 'untrusted_script_url', ...(installCommand ? { installCommand } : {}) };
    }
    const rawBuf = await fetchBoundedBytes(
      fetchImpl,
      origin,
      scriptUrl.toString(),
      { method: 'GET' },
      { timeoutMs: httpTimeoutMs, maxBytes: MAX_SCRIPT_BYTES },
    );
    if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_SCRIPT_BYTES) {
      warn(`Warning: controlled-node installer script size is invalid (${rawBuf.byteLength} bytes).${installCommand ? ` Run manually: ${installCommand}` : ''}`);
      return { status: 'failed', reason: 'invalid_script_size', ...(installCommand ? { installCommand } : {}) };
    }
    const actualDigest = createHash('sha256').update(rawBuf).digest();
    const expectedDigest = Buffer.from(expectedSha256, 'hex');
    if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
      warn(`Warning: controlled-node installer checksum mismatch; refusing to execute.${installCommand ? ` Run manually: ${installCommand}` : ''}`);
      return { status: 'failed', reason: 'script_sha256_mismatch', ...(installCommand ? { installCommand } : {}) };
    }
    const scriptText = rawBuf.toString('utf8');
    const validEnvelope = target.os === CONTROLLED_NODE_OS_WIN
      ? scriptText.includes('Invoke-ImcodesInstall')
      : scriptText.startsWith('#!/bin/sh');
    if (!validEnvelope) {
      warn(`Warning: controlled-node installer script envelope check failed.${installCommand ? ` Run manually: ${installCommand}` : ''}`);
      return { status: 'failed', reason: 'invalid_script_envelope', ...(installCommand ? { installCommand } : {}) };
    }
    scriptBytes = rawBuf;
  } catch (error) {
    let reason = 'script_fetch_error';
    if (error instanceof BoundedResponseError) {
      if (error.code === 'payload_too_large') reason = 'invalid_script_size';
      else if (error.code === 'timeout') reason = 'script_download_timeout';
      else if (error.code === 'redirected' || error.code === 'untrusted_response_origin' || error.code === 'http_error') {
        reason = 'script_download_failed';
      }
    }
    warn(`Warning: failed to download controlled-node installer script (${reason}).${installCommand ? ` Run manually: ${installCommand}` : ''}`);
    return { status: 'failed', reason, ...(installCommand ? { installCommand } : {}) };
  }

  const tempBase = deps.tempRoot ?? tmpdir();
  let privateDir: string | null = null;
  try {
    privateDir = await mkdtemp(join(tempBase, 'imcodes-bind-node-'));
    if (platform !== 'win32') await chmod(privateDir, 0o700);
    const ext = target.os === CONTROLLED_NODE_OS_WIN ? 'ps1' : 'sh';
    const scriptPath = join(privateDir, `install.${ext}`);
    const handle = await open(
      scriptPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o700,
    );
    try {
      await handle.writeFile(scriptBytes);
      await handle.sync();
    } finally {
      await handle.close();
    }

    const outcome = await runBindControlledNodeScript({
      platform,
      scriptPath,
      withRemoteDesktop: Boolean(input.withRemoteDesktop),
      isRoot: isRoot(),
      isInteractiveTty: isInteractiveTty(),
      env,
      runCommand,
    });
    if (outcome === 'ok') {
      log('Local controlled node installed and linked to this daemon.');
      await triggerMacosOnboarding();
      return { status: 'installed', os: target.os, arch: target.arch };
    }
    const fallbackNote = installCommand ? ` Run manually with administrator/root privileges:\n  ${installCommand}` : ` Install manually from ${origin}.`;
    if (outcome === 'declined') {
      warn(`Warning: controlled-node administrator elevation was declined; daemon bind remains active.${fallbackNote}`);
      return { status: 'failed', reason: 'elevation_declined', ...(installCommand ? { installCommand } : {}) };
    }
    if (outcome === 'admin_required') {
      warn(`Warning: administrator/sudo privileges are required to install the local controlled node; daemon bind remains active.${fallbackNote}`);
      return { status: 'failed', reason: 'admin_required', ...(installCommand ? { installCommand } : {}) };
    }
    warn(`Warning: controlled-node installation failed; daemon bind remains active.${fallbackNote}`);
    return { status: 'failed', reason: 'install_failed', ...(installCommand ? { installCommand } : {}) };
  } catch {
    const fallbackNote = installCommand ? ` Run manually with administrator/root privileges:\n  ${installCommand}` : ` Install manually from ${origin}.`;
    warn(`Warning: controlled-node installation failed; daemon bind remains active.${fallbackNote}`);
    return { status: 'failed', reason: 'install_failed', ...(installCommand ? { installCommand } : {}) };
  } finally {
    if (privateDir) {
      await rm(privateDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
