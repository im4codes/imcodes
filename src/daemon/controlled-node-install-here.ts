import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CONTROLLED_NODE_ARCH_X64,
  CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL,
  CONTROLLED_NODE_INSTALL_COMMAND_PATH,
  CONTROLLED_NODE_OS_LINUX,
  CONTROLLED_NODE_OS_MAC,
  type ControlledNodeArtifactPair,
} from '../../shared/controlled-node-artifacts.js';
import {
  REMOTE_DESKTOP_LOGIN_SCREEN_ERROR,
  type RemoteDesktopLoginScreenError,
} from '../../shared/remote-desktop-login-screen.js';
import type { DaemonCredential } from './machine-mcp-deps.js';
import logger from '../util/logger.js';

/**
 * Installing the IM.codes controlled node on a Linux or macOS daemon's own
 * computer, when its owner asks for it from the daemon's remote-desktop setup.
 *
 * The daemon runs exactly the script the copyable one-line command runs: it
 * fetches `/i/<code>` from the server it is bound to -- never from a URL taken
 * from the request -- and runs it as root. The install code was minted for this
 * daemon by its owner, so the node enrols linked to it.
 */

/** Downloading the node itself happens inside the script; allow a slow link. */
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const SUDO_PROBE_TIMEOUT_MS = 15_000;
const MAX_SCRIPT_BYTES = 256 * 1024;
const MAX_LOG_STDERR_CHARS = 1024;
const MAX_LOG_MESSAGE_CHARS = 512;
const SUDO = '/usr/bin/sudo';
const OSASCRIPT = '/usr/bin/osascript';

export interface ControlledNodeInstallLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

function sanitizeInstallerLogText(raw: unknown, maxChars: number): string {
  const str = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String(raw);
  const redacted = str
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/("(?:enrollToken|nodeToken|token|accessCode|secret|password)"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
    .replace(/\b(enroll[_-]?token|node[_-]?token|access[_-]?code|token|password|secret)=([^\s&"']+)/gi, '$1=[REDACTED]')
    .replace(/(\/i\/)[A-Za-z0-9_-]+/g, '$1[REDACTED]')
    .trim();
  if (redacted.length <= maxChars) return redacted;
  return `...(truncated)...${redacted.slice(-maxChars)}`;
}

function extractAdminExecError(error: unknown): {
  exitCode: number | string | null;
  signal: string | null;
  killed: boolean;
  stderr: string;
  errorMessage: string;
} {
  const err = (error && typeof error === 'object')
    ? (error as { code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown; message?: unknown })
    : null;
  const exitCode = typeof err?.code === 'number' || typeof err?.code === 'string' ? err.code : null;
  const signal = typeof err?.signal === 'string' ? err.signal : null;
  const killed = Boolean(err?.killed);
  const stderr = sanitizeInstallerLogText(err?.stderr, MAX_LOG_STDERR_CHARS);
  const errorMessage = sanitizeInstallerLogText(
    error instanceof Error ? error.message : err?.message ?? error,
    MAX_LOG_MESSAGE_CHARS,
  );
  return { exitCode, signal, killed, stderr, errorMessage };
}

/** The artifact this computer needs, or null where a daemon cannot install one. */
export function controlledNodeInstallHereTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ControlledNodeArtifactPair | null {
  if (platform === 'linux' && arch === 'x64') {
    return { os: CONTROLLED_NODE_OS_LINUX, arch: CONTROLLED_NODE_ARCH_X64 };
  }
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return { os: CONTROLLED_NODE_OS_MAC, arch: CONTROLLED_NODE_ARTIFACT_ARCH_UNIVERSAL };
  }
  return null;
}

export type ControlledNodeAdminRunOutcome = 'ok' | 'admin_required' | 'declined' | 'failed';

export type ControlledNodeAdminCommandRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<void>;

const runCommand: ControlledNodeAdminCommandRunner = (file, args, timeoutMs) => new Promise(
  (resolve, reject) => {
    execFile(file, [...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: String(stderr ?? '') }));
      else resolve();
    });
  },
);

/**
 * Run the install script as root.
 *
 * A user allowed to sudo without a password installs silently, on either
 * system. Otherwise macOS shows its own administrator prompt on that Mac's
 * screen -- the counterpart of the UAC prompt the Windows install raises -- and
 * Linux reports that someone has to type the password there.
 */
export async function runControlledNodeInstallScriptAsAdmin(
  platform: NodeJS.Platform,
  script: string,
  run: ControlledNodeAdminCommandRunner = runCommand,
  isRoot: boolean = typeof process.getuid === 'function' && process.getuid() === 0,
  log: ControlledNodeInstallLogger = logger,
): Promise<ControlledNodeAdminRunOutcome> {
  if (isRoot) {
    try {
      await run('/bin/sh', [script], INSTALL_TIMEOUT_MS);
      return 'ok';
    } catch (error) {
      log.warn({ platform, elevation: 'root', ...extractAdminExecError(error) }, 'controlled-node install script failed');
      return 'failed';
    }
  }
  const passwordless = await run(SUDO, ['-n', 'true'], SUDO_PROBE_TIMEOUT_MS).then(() => true, () => false);
  if (passwordless) {
    try {
      await run(SUDO, ['-n', '/bin/sh', script], INSTALL_TIMEOUT_MS);
      return 'ok';
    } catch (error) {
      log.warn({ platform, elevation: 'sudo', ...extractAdminExecError(error) }, 'controlled-node install script failed');
      return 'failed';
    }
  }
  if (platform !== 'darwin') {
    log.warn({ platform, elevation: 'sudo_probe' }, 'controlled-node install requires passwordless sudo or manual privilege elevation');
    return 'admin_required';
  }
  // The path travels as an argument, never inside the AppleScript source.
  try {
    await run(OSASCRIPT, [
      '-e', 'on run argv',
      '-e', 'do shell script "/bin/sh " & quoted form of (item 1 of argv) with administrator privileges',
      '-e', 'end run',
      script,
    ], INSTALL_TIMEOUT_MS);
    return 'ok';
  } catch (error) {
    const rawStderr = error && typeof error === 'object' ? String((error as { stderr?: unknown }).stderr ?? '') : '';
    if (/\(-128\)|User canceled/i.test(rawStderr)) {
      return 'declined';
    }
    log.warn({ platform, elevation: 'osascript', ...extractAdminExecError(error) }, 'controlled-node install script failed');
    return 'failed';
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export interface InstallControlledNodeHereInput {
  /** Minted by the owner's browser for this daemon. */
  installCode: string;
  platform: NodeJS.Platform;
  /** Where the daemon keeps downloads. */
  root: string;
  loadCredential: () => Promise<DaemonCredential | null>;
  fetchImpl?: typeof fetch;
  runAsAdmin?: (platform: NodeJS.Platform, script: string) => Promise<ControlledNodeAdminRunOutcome>;
  onState?: (state: 'downloading' | 'elevating') => void;
  log?: ControlledNodeInstallLogger;
}

/**
 * Fetch the install code's script from this daemon's own server and run it as
 * root. Returns null on success, or the reason to report. Like the Windows
 * install, the node enrols itself from inside the script, so the browser sees
 * the outcome as the machine appearing, linked to this daemon.
 */
export async function installControlledNodeHere(
  input: InstallControlledNodeHereInput,
): Promise<RemoteDesktopLoginScreenError | null> {
  const log = input.log ?? logger;
  const credential = await input.loadCredential();
  if (!credential) return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.NOT_BOUND;

  input.onState?.('downloading');
  let script: string;
  try {
    const url = new URL(`${CONTROLLED_NODE_INSTALL_COMMAND_PATH}/${input.installCode}`, credential.serverUrl);
    // The script runs as root, so it is only ever fetched over TLS (loopback
    // HTTP only for a development server), and never through a redirect.
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
      log.warn({ platform: input.platform, protocol: url.protocol }, 'controlled-node install script URL refused');
      return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED;
    }
    const response = await (input.fetchImpl ?? fetch)(url, { redirect: 'error' });
    if (!response.ok) {
      log.warn({ platform: input.platform, status: response.status }, 'controlled-node install script download failed');
      return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED;
    }
    script = await response.text();
  } catch (error) {
    log.warn(
      { platform: input.platform, errorMessage: sanitizeInstallerLogText(error instanceof Error ? error.message : error, MAX_LOG_MESSAGE_CHARS) },
      'controlled-node install script download failed',
    );
    return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED;
  }
  if (!script.startsWith('#!/bin/sh') || Buffer.byteLength(script) > MAX_SCRIPT_BYTES) {
    log.warn({ platform: input.platform, scriptBytes: Buffer.byteLength(script) }, 'controlled-node install script validation failed');
    return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED;
  }

  const directory = join(input.root, 'node-install');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Named by content so a retry cannot run a stale download.
  const scriptPath = join(directory, `install-${createHash('sha256').update(script).digest('hex').slice(0, 16)}.sh`);
  await writeFile(scriptPath, script, { mode: 0o700 });
  input.onState?.('elevating');
  try {
    const outcome = await (input.runAsAdmin
      ? input.runAsAdmin(input.platform, scriptPath)
      : runControlledNodeInstallScriptAsAdmin(input.platform, scriptPath, runCommand, undefined, log));
    if (outcome === 'ok') return null;
    if (outcome === 'admin_required') return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.ADMIN_REQUIRED;
    if (outcome === 'declined') return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.ELEVATION_DECLINED;
    return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.INSTALL_FAILED;
  } finally {
    await rm(scriptPath, { force: true }).catch(() => {});
  }
}
