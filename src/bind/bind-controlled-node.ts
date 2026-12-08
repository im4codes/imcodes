import { execFile, spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, lstatSync, readFileSync } from 'node:fs';
import { chmod, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 as pathWin32 } from 'node:path';
import { CONTROLLED_NODE_ABI_EDGE } from '../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_ARCH_ARM64,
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
import { resolvePosixDaemonServicePaths } from '../util/posix-daemon-service.js';
import { isScopedImcodesHome, resolveImcodesHome } from '../util/windows-daemon-lock.js';

const EXPECTED_USER_ID_HEADER = 'X-IMCodes-Expected-User-Id';
const INSTALL_CODE_RE = /^[0-9A-HJKMNPQRSTVWXYZ]{12}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const MAX_PUBLIC_IDENTITY_BYTES = 4096;
const MAX_SCRIPT_BYTES = 256 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const SUDO_PROBE_TIMEOUT_MS = 15_000;
const SUDO = '/usr/bin/sudo';
const OSASCRIPT = '/usr/bin/osascript';

export type BindControlledNodeOutcome =
  | { status: 'installed'; os: string; arch: string }
  | { status: 'already_registered'; nodeId: string }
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
  fetchImpl?: typeof fetch;
  runCommand?: BindControlledNodeCommandRunner;
  isRoot?: () => boolean;
  isInteractiveTty?: () => boolean;
  isScoped?: () => boolean;
  log?: (line: string) => void;
  warn?: (line: string) => void;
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
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(Object.assign(new Error(`command exited with code ${code ?? 'null'}`), { exitCode: code }));
      });
    });
  }
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { timeout: options.timeoutMs, maxBuffer: 8 * 1024 * 1024, env },
      (error, _stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr: String(stderr ?? '') }));
        else resolve();
      },
    );
  });
};

function isElevationDeclinedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { message?: unknown; stderr?: unknown; status?: unknown };
  const text = `${String(err.message ?? '')} ${String(err.stderr ?? '')}`;
  return /1223|canceled by the user|cancelled by the user|\(-128\)|User canceled/i.test(text);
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
        await runCommand(
          psExe,
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-ImcodesNonInteractive'],
          { timeoutMs: INSTALL_TIMEOUT_MS, interactive: isInteractiveTty },
        );
        return 'ok';
      } catch {
        return 'failed';
      }
    }
    // Wait for elevated child completion via RunAs -PassThru -Wait instead of returning detached.
    const launcherScript = [
      '$ErrorActionPreference = "Stop"',
      '$ps = $env:IMCODES_POWERSHELL_EXE',
      '$script = $env:IMCODES_NODE_INSTALL_SCRIPT',
      'if ([string]::IsNullOrWhiteSpace($ps) -or [string]::IsNullOrWhiteSpace($script)) { exit 2 }',
      'if (-not (Test-Path -LiteralPath $script)) { exit 2 }',
      '$argLine = \'-NoProfile -ExecutionPolicy Bypass -File "\' + $script + \'" -ImcodesNonInteractive\'',
      '$p = Start-Process -FilePath $ps -ArgumentList $argLine -Verb RunAs -PassThru -Wait',
      'if (-not $p) { exit 1 }',
      'exit $p.ExitCode',
    ].join('; ');
    const encoded = Buffer.from(launcherScript, 'utf16le').toString('base64');
    try {
      await runCommand(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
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
  const directEnv = forwardLinuxRd ? { IMCODES_INSTALL_REMOTE_DESKTOP: '1' } : undefined;
  // Run env assignment inside /bin/sh -c after sudo's env_reset so sudoers without SETENV still forwards it.
  const buildPosixSudoArgs = (nonInteractive: boolean): string[] => {
    const prefix = nonInteractive ? ['-n'] : [];
    if (forwardLinuxRd) {
      return [...prefix, '/bin/sh', '-c', 'IMCODES_INSTALL_REMOTE_DESKTOP=1 exec /bin/sh "$1"', '_', scriptPath];
    }
    return [...prefix, '/bin/sh', scriptPath];
  };

  if (isRoot) {
    try {
      await runCommand('/bin/sh', [scriptPath], {
        timeoutMs: INSTALL_TIMEOUT_MS,
        interactive: isInteractiveTty,
        extraEnv: directEnv,
      });
      return 'ok';
    } catch {
      return 'failed';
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
      if (platform !== 'darwin') {
        return isElevationDeclinedError(error) ? 'declined' : 'failed';
      }
      // On macOS, fall through to GUI administrator prompt if sudo failed or was unavailable.
    }
  }

  const passwordless = await runCommand(SUDO, ['-n', 'true'], { timeoutMs: SUDO_PROBE_TIMEOUT_MS })
    .then(() => true, () => false);
  if (passwordless) {
    try {
      await runCommand(SUDO, buildPosixSudoArgs(true), { timeoutMs: INSTALL_TIMEOUT_MS });
      return 'ok';
    } catch {
      return 'failed';
    }
  }

  if (platform === 'darwin') {
    try {
      await runCommand(
        OSASCRIPT,
        [
          '-e', 'on run argv',
          '-e', 'do shell script "/bin/sh " & quoted form of (item 1 of argv) with administrator privileges',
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

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, redirect: 'error', signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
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

  const origin = validateTrustedServerOrigin(input.workerUrl);
  if (!origin) {
    warn('Warning: skipped automatic controlled-node setup (server URL must use HTTPS or loopback HTTP).');
    return { status: 'failed', reason: 'invalid_server_url_protocol' };
  }

  const identityPaths = deps.identityPaths ?? defaultControlledNodeIdentityPaths(platform, env);
  const existingIdentity = readControlledNodePublicIdentity(identityPaths);
  if (input.isRebind && !input.force && existingIdentity && existingIdentity.serverUrl === origin) {
    log(`Local controlled node ${existingIdentity.nodeId} is already registered for ${origin} (pass --force to reinstall/re-link).`);
    return { status: 'already_registered', nodeId: existingIdentity.nodeId };
  }

  log(`Setting up local controlled node (${target.os}/${target.arch})...`);

  let userId = '';
  try {
    const meRes = await fetchWithTimeout(fetchImpl, `${origin}/api/auth/user/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${input.apiKey}` },
    });
    if (!meRes.ok) {
      warn(`Warning: failed to verify user identity for controlled-node setup (HTTP ${meRes.status}). You can install it later from ${origin}.`);
      return { status: 'failed', reason: `user_me_http_${meRes.status}` };
    }
    const meJson = await meRes.json().catch(() => null) as { id?: unknown } | null;
    userId = typeof meJson?.id === 'string' ? meJson.id.trim() : '';
    if (!userId) {
      warn(`Warning: controlled-node setup could not determine account ID. You can install it later from ${origin}.`);
      return { status: 'failed', reason: 'user_me_missing_id' };
    }
  } catch {
    warn(`Warning: network error while preparing controlled-node setup. You can install it later from ${origin}.`);
    return { status: 'failed', reason: 'user_me_fetch_error' };
  }

  let installCode = '';
  let expectedSha256 = '';
  let installCommand: string | undefined;
  try {
    const ticketRes = await fetchWithTimeout(fetchImpl, `${origin}/api/enroll/v2/ticket`, {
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
      }),
    });
    if (!ticketRes.ok) {
      const errBody = await ticketRes.json().catch(() => null) as { error?: unknown } | null;
      const errCode = typeof errBody?.error === 'string' ? errBody.error : `http_${ticketRes.status}`;
      warn(`Warning: controlled-node auto-install skipped (${errCode}). You can install it later from ${origin}.`);
      return { status: 'failed', reason: errCode };
    }
    const minted = await ticketRes.json().catch(() => null) as {
      installCode?: unknown;
      installScriptSha256?: unknown;
      installCommand?: unknown;
    } | null;
    installCode = typeof minted?.installCode === 'string' ? minted.installCode.trim() : '';
    expectedSha256 = typeof minted?.installScriptSha256 === 'string' ? minted.installScriptSha256.trim().toLowerCase() : '';
    installCommand = typeof minted?.installCommand === 'string' && minted.installCommand.trim()
      ? minted.installCommand.trim()
      : undefined;
    if (!INSTALL_CODE_RE.test(installCode) || !SHA256_HEX_RE.test(expectedSha256)) {
      warn(`Warning: server returned an incomplete controlled-node enrollment ticket. You can install it manually from ${origin}.`);
      return { status: 'failed', reason: 'invalid_ticket_response', ...(installCommand ? { installCommand } : {}) };
    }
  } catch {
    warn(`Warning: failed to mint controlled-node enrollment ticket. You can install it later from ${origin}.`);
    return { status: 'failed', reason: 'ticket_fetch_error' };
  }

  let scriptBytes: Buffer;
  try {
    const scriptUrl = new URL(`${CONTROLLED_NODE_INSTALL_COMMAND_PATH}/${installCode}`, origin);
    const trustedScriptOrigin = validateTrustedServerOrigin(scriptUrl.toString());
    if (!trustedScriptOrigin || trustedScriptOrigin !== origin) {
      warn(`Warning: refused untrusted controlled-node installer URL.${installCommand ? ` Manual fallback: ${installCommand}` : ''}`);
      return { status: 'failed', reason: 'untrusted_script_url', ...(installCommand ? { installCommand } : {}) };
    }
    const dlRes = await fetchWithTimeout(fetchImpl, scriptUrl.toString(), { method: 'GET' });
    const responseOrigin = dlRes.url ? validateTrustedServerOrigin(dlRes.url) : origin;
    if (dlRes.redirected || !responseOrigin || responseOrigin !== origin || !dlRes.ok) {
      warn(`Warning: controlled-node installer download failed (HTTP ${dlRes.status}).${installCommand ? ` Run manually: ${installCommand}` : ''}`);
      return { status: 'failed', reason: 'script_download_failed', ...(installCommand ? { installCommand } : {}) };
    }
    const rawBuf = Buffer.from(await dlRes.arrayBuffer());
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
  } catch {
    warn(`Warning: failed to download controlled-node installer script.${installCommand ? ` Run manually: ${installCommand}` : ''}`);
    return { status: 'failed', reason: 'script_fetch_error', ...(installCommand ? { installCommand } : {}) };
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
