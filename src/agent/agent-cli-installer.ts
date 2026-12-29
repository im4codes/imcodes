import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  AGENT_AVAILABILITY_MSG,
  AGENT_INSTALL_STAGE,
  AGENT_INSTALL_STATUS,
  type AgentInstallStage,
  type SessionInstallAgentProgressMessage,
} from '../../shared/agent-availability.js';
import { CLAUDE_CODE_CLI_SDK_AGENT_TYPE, type SessionAgentType } from '../../shared/agent-types.js';
import { AGY_SDK_PROVIDER_ID } from '../../shared/agy-agent.js';
import { CODEBUDDY_PROVIDER_IDS } from '../../shared/codebuddy.js';
import { DOUBAO_CLI_PROVIDER_ID } from '../../shared/doubao-cli.js';
import { HERMES_AGENT_PROVIDER_ID } from '../../shared/hermes-agent.js';
import { TRAE_CLI_PROVIDER_ID } from '../../shared/trae-cli.js';
import {
  buildAbortSignal,
  createProxyAwareFetch,
  defaultCheckFileExecutable,
  fetchWithSafeRedirects,
  findCommandInEnvPath,
  parseBooleanEnv,
  readResponseBufferWithProgress,
  resolveCopilotRuntimePlatform,
  type CliInstallProgressEvent,
  type InstallCliResult,
} from '../node/cli-install-helpers.js';
import {
  installAgyCli,
  installClaudeCli,
  installCodexCli,
  installCopilotCli,
  isAgentCliOptedOut,
  resolveAgyManifestPlatform,
  resolveClaudePlatformPackage,
  resolveCodexPlatformSuffix,
  type InstallSingleCliOptions,
} from '../node/install-default-agent-clis.js';
import {
  installDoubaoCli,
  resolveDoubaoPlatform,
  type InstallDoubaoCliOptions,
} from '../node/install-doubao-cli.js';
import {
  installOpenCodeCli,
  isOpenCodeOptedOut,
  resolveOpenCodePlatformPackage,
  type InstallOpenCodeOptions,
} from '../node/install-opencode-cli.js';
import { killProcessTree } from '../util/kill-process-tree.js';
import { augmentEnvWithWindowsCrtFallback } from '../util/windows-crt-fallback.js';
import { DSH_SUPPORTED_PACKAGE } from './providers/deepseek-harness/runtime.js';
import { PI_SUPPORTED_PACKAGE } from './providers/pi/runtime.js';
import { getNpmUserPrefixDir, omitWindowsEnvKeys, resolveNodePackageRoot } from './transport-paths.js';

const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60_000;
const HERMES_COMMAND_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_SCRIPT_DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_INSTALL_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_LENGTH = 240;

const KIMI_UNIX_INSTALL_URL = 'https://code.kimi.com/kimi-code/install.sh';
const KIMI_WIN_INSTALL_URL = 'https://code.kimi.com/kimi-code/install.ps1';
const CODEBUDDY_UNIX_INSTALL_URL = 'https://copilot.tencent.com/cli/install.sh';
const CODEBUDDY_WIN_INSTALL_URL = 'https://copilot.tencent.com/cli/install.ps1';
const QWEN_UNIX_INSTALL_URL = 'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh';
const QWEN_WIN_INSTALL_URL = 'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1';
const QODER_UNIX_INSTALL_URL = 'https://qoder.com/install';
const QODER_WIN_INSTALL_URL = 'https://qoder.com/install.ps1';
const MUSE_UNIX_INSTALL_URL = 'https://muse.meta.com/install.sh';
const CURSOR_UNIX_INSTALL_URL = 'https://cursor.com/install';
const CURSOR_WIN_INSTALL_URL = 'https://cursor.com/install?win32=true';
const HERMES_UNIX_INSTALL_URL = 'https://hermes-agent.nousresearch.com/install.sh';
const HERMES_WIN_INSTALL_URL = 'https://hermes-agent.nousresearch.com/install.ps1';
const GROK_UNIX_INSTALL_URL = 'https://grok.com/product/build/install.sh';
const GROK_WIN_INSTALL_URL = 'https://x.ai/cli/unified/install.ps1';
const TRAE_UNIX_INSTALL_URL = 'https://trae.cn/trae-cli/install_v2.sh';
const TRAE_WIN_INSTALL_URL = 'https://trae.cn/trae-cli/install_v2.ps1';

export type InstallPlanKind =
  | { kind: 'builtin'; tool: 'agy' | 'codex' | 'claude' | 'opencode' | 'copilot' | 'doubao' }
  | { kind: 'npm'; packageName: string; extraArgs?: readonly string[]; unixFallbackScriptUrl?: string }
  | {
      kind: 'script';
      unixUrl?: string;
      unixArgs?: readonly string[];
      winUrl?: string;
      winArgs?: readonly string[];
      timeoutMs?: number;
    }
  | { kind: 'unsupported' };

export interface CommandRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface AgentCliInstallerDeps {
  platform: NodeJS.Platform;
  arch: string;
  isMusl?: boolean;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  fetchImpl: typeof fetch;
  commandTimeoutMs: number;
  installAgyCli: (opts: InstallSingleCliOptions) => Promise<InstallCliResult>;
  installCodexCli: (opts: InstallSingleCliOptions) => Promise<InstallCliResult>;
  installClaudeCli: (opts: InstallSingleCliOptions) => Promise<InstallCliResult>;
  installOpenCodeCli: (opts: InstallOpenCodeOptions) => Promise<InstallCliResult>;
  installCopilotCli: (opts: InstallSingleCliOptions) => Promise<InstallCliResult>;
  installDoubaoCli: (opts: InstallDoubaoCliOptions) => Promise<InstallCliResult>;
  resolvePackageRoot: (packageName: string) => string | null;
  hasExplicitTimeout?: boolean;
  runCommand: (
    command: string,
    args: readonly string[],
    opts: { env: NodeJS.ProcessEnv; timeoutMs: number; cwd?: string },
  ) => Promise<CommandRunResult>;
  isPathWritable: (targetPath: string) => Promise<boolean>;
  isNpmAvailable: (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => Promise<boolean>;
  verifyInstalled: (agentId: SessionAgentType) => Promise<{ installed: boolean; reason?: string }>;
  now: () => number;
}

export interface InstallAgentCliOptions {
  onProgress?: (msg: SessionInstallAgentProgressMessage) => void;
  deps?: Partial<AgentCliInstallerDeps>;
}

interface InFlightInstallEntry {
  promise: Promise<SessionInstallAgentProgressMessage>;
  subscribers: Set<(msg: SessionInstallAgentProgressMessage) => void>;
  latest: SessionInstallAgentProgressMessage;
}

const inFlightInstalls = new Map<SessionAgentType, InFlightInstallEntry>();

export function __resetAgentCliInstallerForTests(): void {
  inFlightInstalls.clear();
}

/** Snapshot of currently running installs for reconnect / late-subscriber sync. */
export function getInFlightInstallProgressSnapshots(): SessionInstallAgentProgressMessage[] {
  return [...inFlightInstalls.values()].map((entry) => ({ ...entry.latest }));
}

export interface AgentInstallTargetOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  env?: NodeJS.ProcessEnv;
  resolvePackageRoot?: (packageName: string) => string | null;
}

function normalizeInstallTargetOptions(
  platformOrOpts: NodeJS.Platform | AgentInstallTargetOptions = {},
): Required<Pick<AgentInstallTargetOptions, 'platform' | 'arch' | 'env' | 'resolvePackageRoot'>> & { isMusl?: boolean } {
  if (typeof platformOrOpts === 'string') {
    return {
      platform: platformOrOpts,
      arch: process.arch,
      env: process.env,
      resolvePackageRoot: resolveNodePackageRoot,
    };
  }
  return {
    platform: platformOrOpts.platform ?? process.platform,
    arch: platformOrOpts.arch ?? process.arch,
    ...(platformOrOpts.isMusl !== undefined ? { isMusl: platformOrOpts.isMusl } : {}),
    env: platformOrOpts.env ?? process.env,
    resolvePackageRoot: platformOrOpts.resolvePackageRoot ?? resolveNodePackageRoot,
  };
}

export function resolveAgentInstallPlan(
  agentId: SessionAgentType,
  platformOrOpts: NodeJS.Platform | AgentInstallTargetOptions = process.platform,
): InstallPlanKind {
  const { platform, arch, isMusl, env, resolvePackageRoot } = normalizeInstallTargetOptions(platformOrOpts);
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    return { kind: 'unsupported' };
  }
  switch (agentId) {
    case AGY_SDK_PROVIDER_ID:
      if (isAgentCliOptedOut('IMCODES_SKIP_AGY', { env }) || !resolveAgyManifestPlatform({ platform, arch, isMusl })) {
        return { kind: 'unsupported' };
      }
      return { kind: 'builtin', tool: 'agy' };
    case 'codex-sdk':
    case 'codex':
      if (isAgentCliOptedOut('IMCODES_SKIP_CODEX', { env }) || !resolveCodexPlatformSuffix({ platform, arch })) {
        return { kind: 'unsupported' };
      }
      return { kind: 'builtin', tool: 'codex' };
    case 'claude-code-sdk':
    case CLAUDE_CODE_CLI_SDK_AGENT_TYPE:
    case 'claude-code':
      if (isAgentCliOptedOut('IMCODES_SKIP_CLAUDE', { env }) || !resolveClaudePlatformPackage({ platform, arch, isMusl })) {
        return { kind: 'unsupported' };
      }
      return { kind: 'builtin', tool: 'claude' };
    case 'opencode-sdk':
    case 'opencode':
      if (
        parseBooleanEnv(env.IMCODES_SKIP_AGENT_CLIS)
        || isOpenCodeOptedOut({ env })
        || !resolveOpenCodePlatformPackage({ platform, arch, isMusl })
      ) {
        return { kind: 'unsupported' };
      }
      return { kind: 'builtin', tool: 'opencode' };
    case 'kimi-sdk':
      return {
        kind: 'script',
        unixUrl: KIMI_UNIX_INSTALL_URL,
        winUrl: KIMI_WIN_INSTALL_URL,
      };
    case CODEBUDDY_PROVIDER_IDS.CHINA:
    case CODEBUDDY_PROVIDER_IDS.INTERNATIONAL:
      return {
        kind: 'script',
        unixUrl: CODEBUDDY_UNIX_INSTALL_URL,
        winUrl: CODEBUDDY_WIN_INSTALL_URL,
      };
    case 'pi':
      return { kind: 'npm', packageName: PI_SUPPORTED_PACKAGE, extraArgs: ['--ignore-scripts'] };
    case 'deepseek-harness':
      return { kind: 'npm', packageName: DSH_SUPPORTED_PACKAGE };
    case 'qwen':
      return {
        kind: 'script',
        unixUrl: QWEN_UNIX_INSTALL_URL,
        unixArgs: ['--method', 'standalone', '--no-modify-path'],
        winUrl: QWEN_WIN_INSTALL_URL,
      };
    case 'muse-code-sdk':
      return platform === 'darwin' || platform === 'linux'
        ? { kind: 'script', unixUrl: MUSE_UNIX_INSTALL_URL }
        : { kind: 'unsupported' };
    case 'cursor-headless':
      return {
        kind: 'script',
        unixUrl: CURSOR_UNIX_INSTALL_URL,
        winUrl: CURSOR_WIN_INSTALL_URL,
      };
    case HERMES_AGENT_PROVIDER_ID:
      return {
        kind: 'script',
        unixUrl: HERMES_UNIX_INSTALL_URL,
        unixArgs: ['--non-interactive', '--skip-setup'],
        winUrl: HERMES_WIN_INSTALL_URL,
        winArgs: ['-NonInteractive', '-SkipSetup', '-NoGatewayService'],
        timeoutMs: HERMES_COMMAND_TIMEOUT_MS,
      };
    case 'grok-sdk':
      return {
        kind: 'script',
        unixUrl: GROK_UNIX_INSTALL_URL,
        unixArgs: ['--no-modify-path'],
        winUrl: GROK_WIN_INSTALL_URL,
      };
    case 'qoder-sdk':
      if (!resolvePackageRoot('@qoder-ai/qoder-agent-sdk')) {
        return { kind: 'unsupported' };
      }
      return {
        kind: 'script',
        unixUrl: QODER_UNIX_INSTALL_URL,
        winUrl: QODER_WIN_INSTALL_URL,
      };
    case 'copilot-sdk':
      if (
        !resolvePackageRoot('@microsoft/copilot-sdk')
        || !resolveCopilotRuntimePlatform(platform, arch, Boolean(isMusl))
      ) {
        return { kind: 'unsupported' };
      }
      return { kind: 'builtin', tool: 'copilot' };
    case TRAE_CLI_PROVIDER_ID:
      return {
        kind: 'script',
        unixUrl: TRAE_UNIX_INSTALL_URL,
        winUrl: TRAE_WIN_INSTALL_URL,
      };
    case DOUBAO_CLI_PROVIDER_ID:
      if (isAgentCliOptedOut('IMCODES_SKIP_DOUBAO', { env }) || !resolveDoubaoPlatform({ platform, arch })) {
        return { kind: 'unsupported' };
      }
      return { kind: 'builtin', tool: 'doubao' };
    case 'openclaw':
    case 'shell':
    case 'script':
      return { kind: 'unsupported' };
  }
}

export function isAgentInstallable(
  agentId: SessionAgentType,
  platformOrOpts: NodeJS.Platform | AgentInstallTargetOptions = process.platform,
): boolean {
  return resolveAgentInstallPlan(agentId, platformOrOpts).kind !== 'unsupported';
}

export function sanitizeInstallError(raw: unknown): string {
  const rawStr = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw ?? '');
  let cleaned = rawStr
    // Strip URL userinfo credentials regardless of whether query/fragment exists
    .replace(/(https?:\/\/)[^/\s@"'`]+@/gi, '$1[REDACTED]@')
    // Strip URL query strings and fragments
    .replace(/(https?:\/\/[^\s?#'"`]+)[?#][^\s"'`]*/gi, '$1')
    // Strip Authorization headers / Bearer tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    // Strip well-known API key/token prefixes
    .replace(/\b(?:sk|xai|ghp|gho|github_pat|glpat|npm|AIza|AKIA)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    // Strip CLI flags passing secrets (both `--flag=secret` and `--flag "secret"`)
    .replace(/(--?(?:token|api[-_]?key|secret|password|auth(?:[-_]?token)?))(?:=|\s+)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'`;]+)/gi, '$1=[REDACTED]')
    // Strip env-style secret assignments (double-quoted, single-quoted, and unquoted)
    .replace(/\b([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL)[A-Z0-9_]*)\s*=\s*"(?:[^"\\]|\\.)*"/gi, '$1=[REDACTED]')
    .replace(/\b([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL)[A-Z0-9_]*)\s*=\s*'[^']*'/gi, '$1=[REDACTED]')
    .replace(/\b([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL)[A-Z0-9_]*)=([^\s"'`;]+)/gi, '$1=[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) {
    cleaned = 'Installation failed';
  }
  if (cleaned.length > MAX_ERROR_LENGTH) {
    cleaned = `${cleaned.slice(0, MAX_ERROR_LENGTH - 1)}…`;
  }
  return cleaned;
}

async function defaultRunCommand(
  command: string,
  args: readonly string[],
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number; cwd?: string },
): Promise<CommandRunResult> {
  return await new Promise<CommandRunResult>((resolve, reject) => {
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    const child = spawn(command, [...args], {
      cwd: opts.cwd ?? homedir(),
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(useShell ? { shell: true } : {}),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_CAPTURE_BYTES = 64 * 1024;
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, opts.timeoutMs);
    timer.unref?.();

    const appendChunk = (target: Buffer[], chunk: Buffer) => {
      if (totalBytes >= MAX_CAPTURE_BYTES) return;
      const remaining = MAX_CAPTURE_BYTES - totalBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      target.push(slice);
      totalBytes += slice.length;
    };

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(stdoutChunks, Buffer.from(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(stderrChunks, Buffer.from(chunk)));

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        ...(timedOut ? { timedOut: true } : {}),
      });
    });
  });
}

async function defaultIsPathWritable(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultIsNpmAvailable(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<boolean> {
  const candidates = findCommandInEnvPath(platform === 'win32' ? ['npm.cmd'] : ['npm'], platform, env);
  for (const candidate of candidates) {
    if (platform === 'win32' && !/\.(?:com|exe|bat|cmd)$/i.test(candidate)) continue;
    if (await defaultCheckFileExecutable(candidate, platform)) return true;
  }
  return false;
}

function buildDefaultDeps(overrides?: Partial<AgentCliInstallerDeps>): AgentCliInstallerDeps {
  const platform = overrides?.platform ?? process.platform;
  const rawEnv = overrides?.env ?? process.env;
  return {
    platform,
    arch: overrides?.arch ?? process.arch,
    ...(overrides?.isMusl !== undefined ? { isMusl: overrides.isMusl } : {}),
    env: platform === 'win32'
      ? augmentEnvWithWindowsCrtFallback(rawEnv, { platform })
      : rawEnv,
    homeDir: overrides?.homeDir ?? homedir(),
    fetchImpl: overrides?.fetchImpl ?? fetch,
    commandTimeoutMs: overrides?.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    hasExplicitTimeout: overrides?.hasExplicitTimeout ?? (overrides?.commandTimeoutMs !== undefined),
    installAgyCli: overrides?.installAgyCli ?? installAgyCli,
    installCodexCli: overrides?.installCodexCli ?? installCodexCli,
    installClaudeCli: overrides?.installClaudeCli ?? installClaudeCli,
    installOpenCodeCli: overrides?.installOpenCodeCli ?? installOpenCodeCli,
    installCopilotCli: overrides?.installCopilotCli ?? installCopilotCli,
    installDoubaoCli: overrides?.installDoubaoCli ?? installDoubaoCli,
    resolvePackageRoot: overrides?.resolvePackageRoot ?? resolveNodePackageRoot,
    runCommand: overrides?.runCommand ?? defaultRunCommand,
    isPathWritable: overrides?.isPathWritable ?? defaultIsPathWritable,
    isNpmAvailable: overrides?.isNpmAvailable ?? defaultIsNpmAvailable,
    verifyInstalled: overrides?.verifyInstalled ?? (async () => ({ installed: true })),
    now: overrides?.now ?? (() => Date.now()),
  };
}

function makeProgressMessage(
  agentId: SessionAgentType,
  status: SessionInstallAgentProgressMessage['status'],
  stage: AgentInstallStage,
  now: number,
  opts: { percent?: number; detail?: string; error?: string } = {},
): SessionInstallAgentProgressMessage {
  return {
    type: AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS,
    agentId,
    status,
    stage,
    ...(opts.percent !== undefined ? { percent: Math.max(0, Math.min(100, Math.round(opts.percent))) } : {}),
    ...(opts.detail ? { detail: opts.detail } : {}),
    ...(opts.error ? { error: sanitizeInstallError(opts.error) } : {}),
    updatedAt: now,
  };
}

function formatCommandFailure(res: CommandRunResult, fallback: string): string {
  if (res.timedOut) return 'Installation timed out';
  const summary = `${fallback} (exit ${res.code ?? 'unknown'})`;
  const tail = (res.stderr || res.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' | ');
  if (!tail) return sanitizeInstallError(summary);
  return sanitizeInstallError(`${summary}: ${tail}`);
}

async function runDownloadedInstallScript(
  scriptUrl: string,
  platform: NodeJS.Platform,
  scriptArgs: readonly string[],
  timeoutMs: number,
  deps: AgentCliInstallerDeps,
  emit: (stage: AgentInstallStage, opts?: { percent?: number; detail?: string }) => void,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const isolatedTest = parseBooleanEnv(deps.env.IMCODES_OPENCODE_ISOLATED_TEST);
  let proxy: Awaited<ReturnType<typeof createProxyAwareFetch>> | null = null;
  let stageRoot: string | null = null;
  try {
    proxy = await createProxyAwareFetch(deps.fetchImpl, deps.env, { isolatedTest });
    stageRoot = await mkdtemp(path.join(tmpdir(), 'imcodes-cli-install-'));
    emit(AGENT_INSTALL_STAGE.RESOLVING);
    const parsedUrl = new URL(scriptUrl);
    const res = await fetchWithSafeRedirects(proxy.fetchFn, scriptUrl, {
      signal: buildAbortSignal(DEFAULT_SCRIPT_DOWNLOAD_TIMEOUT_MS),
      allowedProto: parsedUrl.protocol,
      strictOrigin: isolatedTest ? parsedUrl.origin : undefined,
      isolatedTest,
    });
    if (!res.ok) {
      return { ok: false, reason: `Installer download failed (HTTP ${res.status})` };
    }
    emit(AGENT_INSTALL_STAGE.DOWNLOADING, { percent: 0 });
    const scriptBuf = await readResponseBufferWithProgress(res, {
      maxBytes: MAX_INSTALL_SCRIPT_BYTES,
      onProgress: (p) => {
        emit(AGENT_INSTALL_STAGE.DOWNLOADING, {
          ...(p.percent !== undefined ? { percent: p.percent } : {}),
        });
      },
    });

    const isWin = platform === 'win32';
    const scriptFile = path.join(stageRoot, isWin ? 'install.ps1' : 'install.sh');
    await writeFile(scriptFile, scriptBuf, { mode: isWin ? 0o600 : 0o700 });

    emit(AGENT_INSTALL_STAGE.INSTALLING);
    const cmd = isWin ? 'powershell.exe' : 'bash';
    const args = isWin
      ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, ...scriptArgs]
      : [scriptFile, ...scriptArgs];
    const runRes = await deps.runCommand(cmd, args, {
      env: deps.env,
      timeoutMs,
      cwd: deps.homeDir || stageRoot,
    });
    if (runRes.code !== 0 || runRes.timedOut) {
      return { ok: false, reason: formatCommandFailure(runRes, 'Installer script failed') };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: sanitizeInstallError(err) };
  } finally {
    if (proxy) await proxy.close().catch(() => {});
    if (stageRoot) await rm(stageRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function formatNpmMissingReason(packageName: string): string {
  return `Node.js/npm is required to install ${packageName}; install Node.js (with npm) and retry.`;
}

async function isNpmMissingAfterFailure(deps: AgentCliInstallerDeps): Promise<boolean> {
  return !(await deps.isNpmAvailable(deps.env, deps.platform));
}

async function runNpmPackageInstall(
  plan: Extract<InstallPlanKind, { kind: 'npm' }>,
  deps: AgentCliInstallerDeps,
  emit: (stage: AgentInstallStage, opts?: { percent?: number; detail?: string }) => void,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const npmBin = deps.platform === 'win32' ? 'npm.cmd' : 'npm';
  const baseArgs = ['install', '-g', '--no-audit', '--no-fund', ...(plan.extraArgs ?? []), plan.packageName];
  const userPrefix = getNpmUserPrefixDir(deps.platform, deps.homeDir);

  emit(AGENT_INSTALL_STAGE.RESOLVING, { detail: plan.packageName });

  // Probe global npm prefix first; if unwritable (e.g. root-owned /usr/local or locked Windows prefix),
  // configure user-scoped ~/.npm-global via child env (npm_config_prefix) so paths with spaces never split under cmd.exe.
  let useUserPrefixEnv = false;
  let prefixProbeSucceeded = false;
  if (userPrefix) {
    try {
      const prefixProbe = await deps.runCommand(npmBin, ['prefix', '-g'], {
        env: deps.env,
        timeoutMs: 10_000,
        cwd: deps.homeDir || undefined,
      });
      if (prefixProbe.code === 0) {
        prefixProbeSucceeded = true;
        const globalPrefix = prefixProbe.stdout.trim();
        if (globalPrefix) {
          const checkDir = deps.platform === 'win32' ? globalPrefix : path.posix.join(globalPrefix, 'lib');
          const writable = (await deps.isPathWritable(checkDir)) || (await deps.isPathWritable(globalPrefix));
          if (!writable) {
            useUserPrefixEnv = true;
          }
        }
      }
    } catch {
      // Ignore probe error; primary npm invocation below handles missing npm / fallback cleanly.
    }
  }

  const envWithUserPrefix = (): NodeJS.ProcessEnv => (
    userPrefix
      ? { ...omitWindowsEnvKeys(deps.env, 'npm_config_prefix'), npm_config_prefix: userPrefix }
      : deps.env
  );

  emit(AGENT_INSTALL_STAGE.INSTALLING, { detail: plan.packageName });
  try {
    const first = await deps.runCommand(npmBin, baseArgs, {
      env: useUserPrefixEnv ? envWithUserPrefix() : deps.env,
      timeoutMs: deps.commandTimeoutMs,
      cwd: deps.homeDir || undefined,
    });
    if (first.code === 0 && !first.timedOut) {
      return { ok: true };
    }
    if (!first.timedOut && !prefixProbeSucceeded && (await isNpmMissingAfterFailure(deps))) {
      return { ok: false, reason: formatNpmMissingReason(plan.packageName) };
    }
    const combined = `${first.stderr}\n${first.stdout}`;
    if (
      userPrefix
      && !useUserPrefixEnv
      && /EACCES|EPERM|permission denied|access is denied/i.test(combined)
    ) {
      const retry = await deps.runCommand(
        npmBin,
        baseArgs,
        {
          env: envWithUserPrefix(),
          timeoutMs: deps.commandTimeoutMs,
          cwd: deps.homeDir || undefined,
        },
      );
      if (retry.code === 0 && !retry.timedOut) {
        return { ok: true };
      }
      if (!retry.timedOut && !prefixProbeSucceeded && (await isNpmMissingAfterFailure(deps))) {
        return { ok: false, reason: formatNpmMissingReason(plan.packageName) };
      }
      return { ok: false, reason: formatCommandFailure(retry, `npm install ${plan.packageName} failed`) };
    }
    return { ok: false, reason: formatCommandFailure(first, `npm install ${plan.packageName} failed`) };
  } catch (err) {
    const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ENOENT') {
      if (deps.platform !== 'win32' && plan.unixFallbackScriptUrl) {
        return await runDownloadedInstallScript(
          plan.unixFallbackScriptUrl,
          deps.platform,
          [],
          deps.commandTimeoutMs,
          deps,
          emit,
        );
      }
      return { ok: false, reason: formatNpmMissingReason(plan.packageName) };
    }
    return { ok: false, reason: sanitizeInstallError(err) };
  }
}

async function executeAgentInstall(
  agentId: SessionAgentType,
  deps: AgentCliInstallerDeps,
  publish: (msg: SessionInstallAgentProgressMessage) => void,
): Promise<SessionInstallAgentProgressMessage> {
  const emitStage = (stage: AgentInstallStage, opts: { percent?: number; detail?: string } = {}) => {
    publish(makeProgressMessage(agentId, AGENT_INSTALL_STATUS.RUNNING, stage, deps.now(), opts));
  };

  let terminalPublished = false;
  const fail = (error: unknown): SessionInstallAgentProgressMessage => {
    const msg = makeProgressMessage(agentId, AGENT_INSTALL_STATUS.FAILED, AGENT_INSTALL_STAGE.FAILED, deps.now(), {
      error: sanitizeInstallError(error),
    });
    if (!terminalPublished) {
      terminalPublished = true;
      publish(msg);
    }
    return msg;
  };

  try {
    emitStage(AGENT_INSTALL_STAGE.STARTING);

    const plan = resolveAgentInstallPlan(agentId, {
      platform: deps.platform,
      arch: deps.arch,
      ...(deps.isMusl !== undefined ? { isMusl: deps.isMusl } : {}),
      env: deps.env,
      resolvePackageRoot: deps.resolvePackageRoot,
    });
    if (plan.kind === 'unsupported') {
      return fail(`One-click install is not supported for ${agentId}`);
    }

    if (plan.kind === 'builtin') {
      const onProgress = (event: CliInstallProgressEvent) => {
        emitStage(event.stage, {
          ...(event.percent !== undefined ? { percent: event.percent } : {}),
          ...(event.detail ? { detail: event.detail } : {}),
        });
      };
      const commonOpts: InstallSingleCliOptions = {
        homeDir: deps.homeDir,
        platform: deps.platform,
        arch: deps.arch,
        ...(deps.isMusl !== undefined ? { isMusl: deps.isMusl } : {}),
        env: deps.env,
        fetchImpl: deps.fetchImpl,
        onProgress,
      };
      let result: InstallCliResult;
      if (plan.tool === 'agy') {
        result = await deps.installAgyCli(commonOpts);
      } else if (plan.tool === 'codex') {
        result = await deps.installCodexCli(commonOpts);
      } else if (plan.tool === 'claude') {
        result = await deps.installClaudeCli(commonOpts);
      } else if (plan.tool === 'copilot') {
        result = await deps.installCopilotCli(commonOpts);
      } else if (plan.tool === 'doubao') {
        result = await deps.installDoubaoCli(commonOpts);
      } else {
        result = await deps.installOpenCodeCli(commonOpts);
      }
      if (result.status !== 'installed' && result.status !== 'existing') {
        return fail(result.reason || `Installer ended with status: ${result.status}`);
      }
    } else if (plan.kind === 'npm') {
      const npmOutcome = await runNpmPackageInstall(plan, deps, emitStage);
      if (!npmOutcome.ok) {
        return fail(npmOutcome.reason);
      }
    } else {
      const scriptUrl = deps.platform === 'win32' ? plan.winUrl : plan.unixUrl;
      if (!scriptUrl) {
        return fail(`One-click install is not supported for ${agentId} on ${deps.platform}`);
      }
      const scriptArgs = deps.platform === 'win32' ? (plan.winArgs ?? []) : (plan.unixArgs ?? []);
      const scriptTimeoutMs = deps.hasExplicitTimeout
        ? deps.commandTimeoutMs
        : (plan.timeoutMs ?? deps.commandTimeoutMs);
      const scriptOutcome = await runDownloadedInstallScript(
        scriptUrl,
        deps.platform,
        scriptArgs,
        scriptTimeoutMs,
        deps,
        emitStage,
      );
      if (!scriptOutcome.ok) {
        return fail(scriptOutcome.reason);
      }
    }

    emitStage(AGENT_INSTALL_STAGE.VERIFYING);
    const verified = await deps.verifyInstalled(agentId);
    if (!verified.installed) {
      return fail(verified.reason || `${agentId} CLI is still not detected after installation`);
    }

    const done = makeProgressMessage(
      agentId,
      AGENT_INSTALL_STATUS.INSTALLED,
      AGENT_INSTALL_STAGE.DONE,
      deps.now(),
      { percent: 100 },
    );
    terminalPublished = true;
    publish(done);
    return done;
  } catch (err) {
    return fail(err);
  }
}

/**
 * Single-flight CLI installer per `agentId`. Concurrent calls share the active
 * install run and receive the latest snapshot plus subsequent progress events.
 */
export function installAgentCli(
  agentId: SessionAgentType,
  options: InstallAgentCliOptions = {},
): Promise<SessionInstallAgentProgressMessage> {
  const existing = inFlightInstalls.get(agentId);
  if (existing) {
    if (options.onProgress) {
      existing.subscribers.add(options.onProgress);
      options.onProgress(existing.latest);
    }
    return existing.promise;
  }

  const deps = buildDefaultDeps(options.deps);
  const subscribers = new Set<(msg: SessionInstallAgentProgressMessage) => void>();
  if (options.onProgress) {
    subscribers.add(options.onProgress);
  }

  const entry: InFlightInstallEntry = {
    promise: undefined as unknown as Promise<SessionInstallAgentProgressMessage>,
    subscribers,
    latest: makeProgressMessage(agentId, AGENT_INSTALL_STATUS.RUNNING, AGENT_INSTALL_STAGE.STARTING, deps.now()),
  };

  const publish = (msg: SessionInstallAgentProgressMessage) => {
    entry.latest = msg;
    for (const cb of entry.subscribers) {
      try {
        cb(msg);
      } catch {
        // Ignore subscriber callback errors so the install lifecycle completes cleanly.
      }
    }
  };

  entry.promise = executeAgentInstall(agentId, deps, publish).finally(() => {
    if (inFlightInstalls.get(agentId) === entry) {
      inFlightInstalls.delete(agentId);
    }
    entry.subscribers.clear();
  });

  inFlightInstalls.set(agentId, entry);
  return entry.promise;
}
