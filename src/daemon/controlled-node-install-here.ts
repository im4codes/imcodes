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
import { CONTROLLED_NODE_INSTALL_DOWNLOAD_TIMEOUT_MESSAGE } from '../../shared/controlled-node-install.js';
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
const SUDO = '/usr/bin/sudo';
const OSASCRIPT = '/usr/bin/osascript';

export type ControlledNodeInstallStage =
  | 'script_download'
  | 'elevation'
  | 'preflight'
  | 'payload_download'
  | 'binary_download'
  | 'checksum_verify'
  | 'node_install'
  | 'unknown';

export type ControlledNodeInstallFailureCode =
  | 'invalid_server_url_protocol'
  | 'http_error'
  | 'fetch_error'
  | 'invalid_script_envelope'
  | 'needs_root'
  | 'unsupported_os'
  | 'wrong_os_build'
  | 'no_download_tool'
  | 'wget_cannot_pin_redirects'
  | 'payload_download_failed'
  | 'payload_download_timeout'
  | 'payload_empty'
  | 'payload_invalid'
  | 'payload_incomplete'
  | 'non_https_url_refused'
  | 'mismatched_artifact_url_refused'
  | 'abi_not_acknowledged'
  | 'binary_download_failed'
  | 'binary_download_timeout'
  | 'binary_empty'
  | 'no_sha256_tool'
  | 'binary_checksum_mismatch'
  | 'source_artifact_mismatch'
  | 'persisted_abi_mismatch'
  | 'enrollment_abi_mismatch'
  | 'install_journal_corrupt'
  | 'install_journal_transition_error'
  | 'enrollment_redeem_failed'
  | 'staged_executable_error'
  | 'install_identity_error'
  | 'elevation_required'
  | 'sudo_password_required'
  | 'installer_timeout'
  | 'unknown_failure';

export interface ControlledNodeInstallLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

const KNOWN_ERRNO_CODES = new Set([
  'EACCES', 'EPERM', 'ENOENT', 'ETIMEDOUT', 'ECONNREFUSED',
  'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
]);

const STDERR_FAILURE_PATTERNS: ReadonlyArray<{
  pattern: RegExp | string;
  installStage: ControlledNodeInstallStage;
  failureCode: ControlledNodeInstallFailureCode;
}> = [
  { pattern: CONTROLLED_NODE_INSTALL_DOWNLOAD_TIMEOUT_MESSAGE.PAYLOAD, installStage: 'payload_download', failureCode: 'payload_download_timeout' },
  { pattern: CONTROLLED_NODE_INSTALL_DOWNLOAD_TIMEOUT_MESSAGE.BINARY, installStage: 'binary_download', failureCode: 'binary_download_timeout' },
  { pattern: /this installer needs root/i, installStage: 'preflight', failureCode: 'needs_root' },
  { pattern: /unsupported system/i, installStage: 'preflight', failureCode: 'unsupported_os' },
  { pattern: /this command installs the .* build/i, installStage: 'preflight', failureCode: 'wrong_os_build' },
  { pattern: /neither curl nor wget is available/i, installStage: 'preflight', failureCode: 'no_download_tool' },
  { pattern: /cannot restrict redirects/i, installStage: 'preflight', failureCode: 'wget_cannot_pin_redirects' },
  { pattern: /download failed\. The install command may have been revoked or used up/i, installStage: 'payload_download', failureCode: 'payload_download_failed' },
  { pattern: /enrollment payload is empty/i, installStage: 'payload_download', failureCode: 'payload_empty' },
  { pattern: /invalid enrollment payload from server/i, installStage: 'payload_download', failureCode: 'payload_invalid' },
  { pattern: /incomplete enrollment payload from server/i, installStage: 'payload_download', failureCode: 'payload_incomplete' },
  { pattern: /refused non-HTTPS/i, installStage: 'payload_download', failureCode: 'non_https_url_refused' },
  { pattern: /refused mismatched artifact URL/i, installStage: 'payload_download', failureCode: 'mismatched_artifact_url_refused' },
  { pattern: /did not acknowledge the requested ABI/i, installStage: 'payload_download', failureCode: 'abi_not_acknowledged' },
  { pattern: /binary download failed/i, installStage: 'binary_download', failureCode: 'binary_download_failed' },
  { pattern: /downloaded file is empty/i, installStage: 'binary_download', failureCode: 'binary_empty' },
  { pattern: /no SHA-256 verification tool/i, installStage: 'checksum_verify', failureCode: 'no_sha256_tool' },
  { pattern: /downloaded binary checksum mismatch/i, installStage: 'checksum_verify', failureCode: 'binary_checksum_mismatch' },
  { pattern: /does not match the journal source artifact/i, installStage: 'node_install', failureCode: 'source_artifact_mismatch' },
  { pattern: /persisted ABI profile does not match/i, installStage: 'node_install', failureCode: 'persisted_abi_mismatch' },
  { pattern: /stdin enrollment ABI profile does not match/i, installStage: 'node_install', failureCode: 'enrollment_abi_mismatch' },
  { pattern: /install journal is corrupt/i, installStage: 'node_install', failureCode: 'install_journal_corrupt' },
  { pattern: /install journal/i, installStage: 'node_install', failureCode: 'install_journal_transition_error' },
  { pattern: /enrollment_redeem_failed/i, installStage: 'node_install', failureCode: 'enrollment_redeem_failed' },
  { pattern: /staged executable/i, installStage: 'node_install', failureCode: 'staged_executable_error' },
  { pattern: /install identity/i, installStage: 'node_install', failureCode: 'install_identity_error' },
  { pattern: /requires Administrator\/root/i, installStage: 'elevation', failureCode: 'elevation_required' },
  { pattern: /a password is required/i, installStage: 'elevation', failureCode: 'sudo_password_required' },
];

function extractErrnoCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && KNOWN_ERRNO_CODES.has(code)) return code;
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === 'string' && KNOWN_ERRNO_CODES.has(causeCode)) return causeCode;
  }
  return null;
}

function classifyAdminExecError(error: unknown): {
  exitCode: number | null;
  errnoCode: string | null;
  signal: string | null;
  killed: boolean;
  installStage: ControlledNodeInstallStage;
  failureCode: ControlledNodeInstallFailureCode;
  redeemHttpStatus: number | null;
} {
  const err = (error && typeof error === 'object')
    ? (error as { code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown; stdout?: unknown })
    : null;
  const exitCode = typeof err?.code === 'number' && Number.isSafeInteger(err.code) ? err.code : null;
  const errnoCode = extractErrnoCode(error);
  const signal = typeof err?.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(err.signal) ? err.signal : null;
  const killed = Boolean(err?.killed);
  const rawStderr = typeof err?.stderr === 'string' ? err.stderr : '';
  const rawStdout = typeof err?.stdout === 'string' ? err.stdout : '';

  let installStage: ControlledNodeInstallStage = 'unknown';
  let failureCode: ControlledNodeInstallFailureCode = 'unknown_failure';
  for (const entry of STDERR_FAILURE_PATTERNS) {
    if (typeof entry.pattern === 'string' ? rawStderr.includes(entry.pattern) : entry.pattern.test(rawStderr)) {
      installStage = entry.installStage;
      failureCode = entry.failureCode;
      break;
    }
  }
  if (failureCode === 'unknown_failure') {
    if (killed || errnoCode === 'ETIMEDOUT') {
      failureCode = 'installer_timeout';
    }
    if (/imcodes-node:/i.test(rawStderr) || /IM\.codes:\s*installing\.\.\./i.test(rawStdout)) {
      installStage = 'node_install';
    } else if (/IM\.codes:\s*downloading\.\.\./i.test(rawStdout)) {
      installStage = 'payload_download';
    }
  }

  let redeemHttpStatus: number | null = null;
  if (failureCode === 'enrollment_redeem_failed') {
    const match = /enrollment_redeem_failed:(\d{3})(?::|\b)/.exec(rawStderr);
    if (match) {
      const status = Number(match[1]);
      if (Number.isInteger(status) && status >= 100 && status <= 599) redeemHttpStatus = status;
    }
  }

  return {
    exitCode,
    errnoCode,
    signal,
    killed,
    installStage,
    failureCode,
    redeemHttpStatus,
  };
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
    execFile(file, [...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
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
      log.warn({ platform, elevation: 'root', ...classifyAdminExecError(error) }, 'controlled-node install script failed');
      return 'failed';
    }
  }
  const passwordless = await run(SUDO, ['-n', 'true'], SUDO_PROBE_TIMEOUT_MS).then(() => true, () => false);
  if (passwordless) {
    try {
      await run(SUDO, ['-n', '/bin/sh', script], INSTALL_TIMEOUT_MS);
      return 'ok';
    } catch (error) {
      log.warn({ platform, elevation: 'sudo', ...classifyAdminExecError(error) }, 'controlled-node install script failed');
      return 'failed';
    }
  }
  if (platform !== 'darwin') {
    log.warn(
      { platform, elevation: 'sudo_probe', installStage: 'elevation', failureCode: 'sudo_password_required' },
      'controlled-node install requires passwordless sudo or manual privilege elevation',
    );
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
    log.warn({ platform, elevation: 'osascript', ...classifyAdminExecError(error) }, 'controlled-node install script failed');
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
      log.warn(
        { platform: input.platform, installStage: 'script_download', failureCode: 'invalid_server_url_protocol', protocol: url.protocol === 'http:' || url.protocol === 'https:' ? url.protocol : 'other' },
        'controlled-node install script URL refused',
      );
      return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED;
    }
    const response = await (input.fetchImpl ?? fetch)(url, { redirect: 'error' });
    if (!response.ok) {
      log.warn(
        { platform: input.platform, installStage: 'script_download', failureCode: 'http_error', httpStatus: Number.isInteger(response.status) ? response.status : null },
        'controlled-node install script download failed',
      );
      return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED;
    }
    script = await response.text();
  } catch (error) {
    log.warn(
      { platform: input.platform, installStage: 'script_download', failureCode: 'fetch_error', errnoCode: extractErrnoCode(error) },
      'controlled-node install script download failed',
    );
    return REMOTE_DESKTOP_LOGIN_SCREEN_ERROR.DOWNLOAD_FAILED;
  }
  if (!script.startsWith('#!/bin/sh') || Buffer.byteLength(script) > MAX_SCRIPT_BYTES) {
    log.warn(
      { platform: input.platform, installStage: 'script_download', failureCode: 'invalid_script_envelope', scriptBytes: Buffer.byteLength(script) },
      'controlled-node install script validation failed',
    );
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
