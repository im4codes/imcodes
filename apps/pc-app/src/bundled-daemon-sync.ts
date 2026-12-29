import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseLaunchAgentPlistPaths,
  resolveDefaultLaunchAgentPlistPath,
  resolveImcodesHomeDir,
} from './bind.js';
import { compareImcodesVersions, parseImcodesVersion } from './shared-imcodes-version.js';
import { replacePlistProgramArguments, xmlEscapeText } from './shared-macos-daemon-launch.js';

export type BundledDaemonSyncAction =
  | 'skipped_unsupported_platform'
  | 'skipped_unbound'
  | 'skipped_no_bundled_runtime'
  | 'skipped_upgrade_in_progress'
  | 'skipped_non_bundled'
  | 'up_to_date'
  | 'restarted'
  | 'refreshed_and_restarted'
  | 'error';

export interface BundledDaemonSyncResult {
  action: BundledDaemonSyncAction;
  bundledVersion?: string;
  runningVersion?: string | null;
  detail?: string;
}

export interface BundledDaemonExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface BundledDaemonProcessInfo {
  commandLine: string;
  executablePath?: string;
}

export type BundledDaemonExecFn = (
  file: string,
  args: string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<BundledDaemonExecResult>;

export type BundledDaemonSpawnDetachedFn = (
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv },
) => Promise<boolean> | boolean | void;

export interface BundledDaemonSyncOptions {
  platform?: NodeJS.Platform;
  resourcesPath?: string;
  imcodesHome?: string;
  homeDir?: string;
  plistPath?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  commandTimeoutMs?: number;
  stopWaitMs?: number;
  existsSync?: (filePath: string) => boolean;
  readFileSync?: (filePath: string, encoding: 'utf8') => string;
  writeFileSync?: (filePath: string, data: string | Buffer, encoding?: 'utf8', mode?: number) => void;
  mkdirSync?: (dirPath: string, options?: { recursive?: boolean }) => void;
  renameSync?: (oldPath: string, newPath: string) => void;
  statSync?: (filePath: string) => { mode: number };
  isPidAlive?: (pid: number) => boolean;
  inspectProcess?: (pid: number) => Promise<BundledDaemonProcessInfo | null> | BundledDaemonProcessInfo | null;
  exec?: BundledDaemonExecFn;
  spawnDetached?: BundledDaemonSpawnDetachedFn;
  onStateChanged?: () => void;
}

interface BundledRuntimeInfo {
  runtimeRoot: string;
  version: string;
  nodePath: string;
  entryPath: string;
  bootstrapPath?: string;
  binDir?: string;
}

interface DaemonRuntimeMeta {
  pid: number | null;
  version: string | null;
}

type OwnershipKind = 'bundled' | 'legacy_sea' | 'non_bundled' | 'unknown';

interface MacosLoadedServiceInfo {
  loaded: boolean;
  path?: string;
  program?: string;
  arguments: string[];
  state?: string;
}

interface WindowsTaskOwnership {
  status: 'missing' | 'owned' | 'foreign' | 'disabled' | 'unavailable';
}

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_WAIT_MS = 3_000;
const DEFAULT_LAUNCH_AGENT_LABEL = 'imcodes.daemon';
const WINDOWS_TASK_NAME = 'imcodes-daemon';
const UPGRADE_LOCK_DIR_NAME = 'daemon-runtime-upgrade.lock.d';
const WINDOWS_UPGRADE_LOCK_NAME = 'upgrade.lock';

const inFlightByHome = new Map<string, Promise<BundledDaemonSyncResult>>();

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

function defaultExec(
  file: string,
  args: string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<BundledDaemonExecResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: options.timeoutMs,
          killSignal: 'SIGKILL',
          env: options.env,
        },
        (error, stdout, stderr) => {
          const code = error
            ? (typeof (error as { code?: unknown }).code === 'number'
                ? (error as { code: number }).code
                : null)
            : 0;
          resolve({
            status: code,
            stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
            stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
          });
        },
      );
    } catch (err) {
      resolve({
        status: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function defaultSpawnDetached(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv },
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(file, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: options.env,
      });
      child.once('error', () => finish(false));
      child.once('spawn', () => {
        child.unref();
        finish(true);
      });
    } catch {
      finish(false);
    }
  });
}

function normalizeForMatch(rawPath: string): string {
  return rawPath.trim().replace(/^["']|["']$/g, '').replaceAll('\\', '/').toLowerCase();
}

function pathOpsFor(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

function sameNormalizedDir(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    const na = path.win32.resolve(a.replaceAll('/', '\\')).replace(/\\+$/u, '').toLowerCase();
    const nb = path.win32.resolve(b.replaceAll('/', '\\')).replace(/\\+$/u, '').toLowerCase();
    return na === nb;
  }
  return path.posix.resolve(a).replace(/\/+$/u, '') === path.posix.resolve(b).replace(/\/+$/u, '');
}

function resolveBundledRuntime(
  resourcesPath: string | undefined,
  platform: NodeJS.Platform,
  checkExists: (filePath: string) => boolean,
  readText: (filePath: string, encoding: 'utf8') => string,
): BundledRuntimeInfo | null {
  if (!resourcesPath?.trim()) return null;
  const p = pathOpsFor(platform);
  const runtimeRoot = p.join(resourcesPath, 'daemon-runtime');
  const pkgJsonPath = p.join(runtimeRoot, 'package', 'package.json');
  const entryPath = p.join(runtimeRoot, 'package', 'dist', 'src', 'index.js');
  if (!checkExists(pkgJsonPath) || !checkExists(entryPath)) return null;

  let version: string | null = null;
  try {
    const parsed = JSON.parse(readText(pkgJsonPath, 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parseImcodesVersion(parsed.version) !== null) {
      version = parsed.version.trim();
    }
  } catch {
    return null;
  }
  if (!version) return null;

  const nodeCandidates = platform === 'win32'
    ? [p.join(runtimeRoot, 'node.exe'), p.join(runtimeRoot, 'bin', 'node.exe')]
    : [p.join(runtimeRoot, 'bin', 'node')];
  const nodePath = nodeCandidates.find((candidate) => checkExists(candidate));
  if (!nodePath) return null;

  const bootstrapCandidate = p.join(runtimeRoot, 'package', 'bin', 'imcodes-launch.mjs');
  const bootstrapPath = checkExists(bootstrapCandidate) ? bootstrapCandidate : undefined;
  const resourcesBin = p.join(resourcesPath, 'bin');
  const binDir = checkExists(resourcesBin) ? resourcesBin : undefined;

  return {
    runtimeRoot,
    version,
    nodePath,
    entryPath,
    bootstrapPath,
    binDir,
  };
}

function readDaemonRuntimeMeta(
  imcodesHome: string,
  platform: NodeJS.Platform,
  checkExists: (filePath: string) => boolean,
  readText: (filePath: string, encoding: 'utf8') => string,
): DaemonRuntimeMeta {
  const p = pathOpsFor(platform);
  const metaPath = p.join(imcodesHome, 'daemon-runtime.json');
  let pid: number | null = null;
  let version: string | null = null;

  if (checkExists(metaPath)) {
    try {
      const parsed = JSON.parse(readText(metaPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        pid = parsed.pid;
      }
      if (typeof parsed.version === 'string' && parseImcodesVersion(parsed.version) !== null) {
        version = parsed.version.trim();
      }
    } catch {
      // Malformed runtime metadata falls through to daemon.pid and launcher inspection.
    }
  }

  if (pid === null) {
    const pidPath = p.join(imcodesHome, 'daemon.pid');
    if (checkExists(pidPath)) {
      try {
        const raw = readText(pidPath, 'utf8').trim();
        if (/^\d+$/u.test(raw)) {
          pid = Number(raw);
        } else {
          const parsed = JSON.parse(raw) as { pid?: unknown };
          if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
            pid = parsed.pid;
          }
        }
      } catch {
        // Ignore unreadable daemon.pid.
      }
    }
  }

  return { pid, version };
}

function isExplicitlyNonBundledPath(norm: string): boolean {
  return (
    norm.includes('/node_modules/imcodes/')
    || norm.endsWith('/node_modules/imcodes')
    || norm.includes('/.nvm/')
    || norm.includes('/.fnm/')
    || norm.includes('/.volta/')
    || norm.includes('/.asdf/')
    || norm.includes('/opt/homebrew/')
    || norm.includes('/usr/local/')
    || norm.includes('/appdata/roaming/npm/')
    || norm.includes('/program files/nodejs/')
    || norm.endsWith('/imcodes.cmd')
    || norm.endsWith('/imcodes-launch-preflight.cmd')
  );
}

export function classifyDaemonLaunchTarget(
  target: string,
  imcodesHome: string,
  resourcesPath: string,
): OwnershipKind {
  const norm = normalizeForMatch(target);
  if (!norm) return 'unknown';
  if (isExplicitlyNonBundledPath(norm)) return 'non_bundled';

  const normHomeRuntime = `${normalizeForMatch(imcodesHome).replace(/\/+$/u, '')}/daemon-runtime`;
  const normBundledRuntime = `${normalizeForMatch(resourcesPath).replace(/\/+$/u, '')}/daemon-runtime`;

  if (
    norm.includes('/contents/resources/daemon-runtime/')
    || norm.endsWith('/contents/resources/daemon-runtime')
    || norm.includes('/resources/daemon-runtime/')
    || norm.endsWith('/resources/daemon-runtime')
    || norm.startsWith(`${normBundledRuntime}/`)
    || norm === normBundledRuntime
    || norm.startsWith(`${normHomeRuntime}/`)
    || norm === normHomeRuntime
  ) {
    return 'bundled';
  }

  if (
    /\/contents\/resources\/imcodes(?:\s|$)/u.test(norm)
    || /\/resources\/imcodes\.exe(?:\s|$)/u.test(norm)
  ) {
    return 'legacy_sea';
  }

  return 'non_bundled';
}

function readLauncherTargetVersion(
  targets: readonly string[],
  platform: NodeJS.Platform,
  checkExists: (filePath: string) => boolean,
  readText: (filePath: string, encoding: 'utf8') => string,
): string | null {
  const p = pathOpsFor(platform);
  const pkgCandidates = new Set<string>();
  for (const target of targets) {
    const trimmed = target.trim();
    if (!trimmed) continue;
    const norm = normalizeForMatch(trimmed);
    if (norm.endsWith('/dist/src/index.js')) {
      pkgCandidates.add(p.join(p.dirname(trimmed), '..', '..', 'package.json'));
    } else if (norm.endsWith('/bin/imcodes-launch.mjs')) {
      pkgCandidates.add(p.join(p.dirname(trimmed), '..', 'package.json'));
    }
    const rtMatch = /(.+?\/daemon-runtime(?:\/releases\/[^/]+)?)(?:\/|$)/iu.exec(norm);
    if (rtMatch) {
      const idx = rtMatch[1]!.length;
      const prefix = trimmed.slice(0, idx);
      pkgCandidates.add(p.join(prefix, 'package', 'package.json'));
    }
  }
  for (const candidate of pkgCandidates) {
    if (!checkExists(candidate)) continue;
    try {
      const parsed = JSON.parse(readText(candidate, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parseImcodesVersion(parsed.version) !== null) {
        return parsed.version.trim();
      }
    } catch {
      // Ignore unreadable target package.json.
    }
  }
  return null;
}

function parseLaunchAgentLabel(xml: string): string {
  const match = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/u.exec(xml);
  return match?.[1]?.trim() || DEFAULT_LAUNCH_AGENT_LABEL;
}

function parseLaunchAgentHomeEnv(xml: string): string | null {
  const envMatch = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/u.exec(xml);
  if (!envMatch) return null;
  const homeMatch = /<key>IMCODES_HOME<\/key>\s*<string>([\s\S]*?)<\/string>/u.exec(envMatch[1]!);
  if (!homeMatch) return null;
  return homeMatch[1]!
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
    .trim() || null;
}

function parseLaunchctlPrint(stdout: string): MacosLoadedServiceInfo {
  const info: MacosLoadedServiceInfo = { loaded: true, arguments: [] };
  const pathMatch = /^\s*path\s*=\s*(.+)$/mu.exec(stdout);
  if (pathMatch) info.path = pathMatch[1]!.trim();
  const progMatch = /^\s*program\s*=\s*(.+)$/mu.exec(stdout);
  if (progMatch) info.program = progMatch[1]!.trim();
  const stateMatch = /^\s*state\s*=\s*(.+)$/mu.exec(stdout);
  if (stateMatch) info.state = stateMatch[1]!.trim();
  const argsMatch = /^\s*arguments\s*=\s*\{([\s\S]*?)\}/mu.exec(stdout);
  if (argsMatch) {
    info.arguments = argsMatch[1]!
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  return info;
}

function isTargetInsideCurrentBundle(target: string, runtimeRoot: string): boolean {
  const normTarget = normalizeForMatch(target);
  const normRoot = normalizeForMatch(runtimeRoot).replace(/\/+$/u, '');
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

function ensurePlistPathEnv(xml: string, dirsToEnsure: string[]): string {
  if (dirsToEnsure.length === 0) return xml;
  const envMatch = /(<key>EnvironmentVariables<\/key>\s*<dict>[\s\S]*?<key>PATH<\/key>\s*<string>)([\s\S]*?)(<\/string>)/u.exec(xml);
  if (!envMatch) return xml;
  const currentPath = envMatch[2]!
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
  const parts = currentPath.split(':').filter(Boolean);
  const additions = dirsToEnsure.filter((dir) => !parts.includes(dir));
  if (additions.length === 0) return xml;
  const nextPath = [...additions, ...parts].join(':');
  return xml.replace(envMatch[0], `${envMatch[1]}${xmlEscapeText(nextPath)}${envMatch[3]}`);
}

function extractWindowsWatchdogLaunchTargets(content: string): string[] {
  const targets: string[] = [];
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!/^call\s+/iu.test(trimmed)) continue;
    const withoutLog = trimmed.replace(/\s*>>.*$/u, '').trim();
    const rest = withoutLog.replace(/^call\s+/iu, '').trim();
    if (!rest) continue;
    if (/imcodes-launch-preflight/iu.test(rest)) {
      targets.push(rest);
      continue;
    }
    const quotedTokens = [...rest.matchAll(/"([^"]+)"/gu)].map((m) => m[1]!);
    if (quotedTokens.length > 0) {
      for (const token of quotedTokens) {
        if (token.toLowerCase() === 'start' || token.startsWith('--')) continue;
        targets.push(token);
      }
      continue;
    }
    const firstToken = rest.split(/\s+/u)[0];
    if (firstToken) targets.push(firstToken);
  }
  return targets;
}

function renderBundledWatchdogCmd(bundled: BundledRuntimeInfo): string {
  const launchCmd = `call "${bundled.nodePath}" "${bundled.entryPath}" start --foreground`;
  return [
    '@echo off',
    'chcp 65001 >nul 2>&1',
    'set "IMCODES_HOME=%USERPROFILE%\\.imcodes"',
    ':loop',
    'if exist "%IMCODES_HOME%\\upgrade.lock" goto wait_lock',
    `${launchCmd} >> "%IMCODES_HOME%\\watchdog.log" 2>&1`,
    'ping -n 6 127.0.0.1 >nul 2>&1',
    'goto loop',
    ':wait_lock',
    'echo [%date% %time%] Upgrade in progress, waiting for lock to clear... >> "%IMCODES_HOME%\\watchdog.log"',
    ':wait_loop',
    'ping -n 31 127.0.0.1 >nul 2>&1',
    'if not exist "%IMCODES_HOME%\\upgrade.lock" goto lock_cleared',
    'powershell -NoProfile -NonInteractive -Command "$f=\'%IMCODES_HOME%\\upgrade.lock\'; if((Test-Path $f) -and ((Get-Item $f).LastWriteTime -lt (Get-Date).AddMinutes(-10))){Remove-Item -Force -ErrorAction SilentlyContinue $f}" >nul 2>&1',
    'if exist "%IMCODES_HOME%\\upgrade.lock" goto wait_loop',
    'echo [%date% %time%] Upgrade lock was stale ^(>10min^) -- removed by watchdog self-heal. >> "%IMCODES_HOME%\\watchdog.log"',
    'goto loop',
    ':lock_cleared',
    'echo [%date% %time%] Upgrade lock cleared, resuming. >> "%IMCODES_HOME%\\watchdog.log"',
    'goto loop',
    '',
  ].join('\r\n');
}

function encodeBundledVbsUtf16(watchdogPath: string): Buffer {
  const vbs = `On Error Resume Next\r\nSet WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run """${watchdogPath}""", 0, True\r\n`;
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vbs, 'utf16le')]);
}

function matchesVerifiedDaemonProcess(
  proc: BundledDaemonProcessInfo,
  imcodesHome: string,
  resourcesPath: string,
  verifiedLauncherTargets: readonly string[],
): boolean {
  const cmdNorm = normalizeForMatch(proc.commandLine);
  const exeNorm = proc.executablePath ? normalizeForMatch(proc.executablePath) : '';
  const hasStartArg = /(?:^|\s)start(?:\s|$)/iu.test(cmdNorm);
  const hasDaemonEntry = cmdNorm.includes('/dist/src/index.js') || cmdNorm.includes('/bin/imcodes-launch.mjs');

  const isOwnedCandidate = (raw: string): boolean => {
    const kind = classifyDaemonLaunchTarget(raw, imcodesHome, resourcesPath);
    if (kind === 'bundled' || kind === 'legacy_sea') return true;
    const normRaw = normalizeForMatch(raw);
    return verifiedLauncherTargets.some((t) => normalizeForMatch(t) === normRaw);
  };

  if (exeNorm && /\/imcodes\.exe$/iu.test(exeNorm)) {
    return isOwnedCandidate(exeNorm) && hasStartArg;
  }
  if (/\/contents\/resources\/imcodes(?:\s|$)/iu.test(cmdNorm)) {
    return isOwnedCandidate(exeNorm || cmdNorm) && hasStartArg;
  }
  if (hasDaemonEntry && hasStartArg) {
    if (exeNorm && isOwnedCandidate(exeNorm)) return true;
    const matchedTarget = verifiedLauncherTargets.find((t) => cmdNorm.includes(normalizeForMatch(t)));
    if (matchedTarget && isOwnedCandidate(matchedTarget)) return true;
  }
  return false;
}

interface SyncVersionDecision {
  shouldSkipAsUpToDate: boolean;
  shouldRewriteLauncher: boolean;
  effectiveVersion: string | null;
  detail?: string;
}

/**
 * Shared strict version-first decision across macOS & Windows:
 * 1. NEVER downgrade when live verified version OR stopped launcher target version is strictly newer than bundled.
 * 2. When stopped (or alive) with version < bundled, ALWAYS rewrite launcher pointing outside current bundle.
 * 3. When alive with version === bundled and valid non-legacy launcher, skip as up_to_date.
 */
function decideBundledDaemonAction(params: {
  isAlive: boolean;
  liveProcessVerified: boolean;
  liveVersion: string | null;
  launcherTargetVersion: string | null;
  metaFallbackVersion: string | null;
  bundledVersion: string;
  isLegacySea: boolean;
  missingTarget: boolean;
  pointsOutsideCurrentBundle: boolean;
}): SyncVersionDecision {
  // Rule 1: Strictly protect any newer version FIRST (even if legacy/missing target).
  const liveCmp = params.isAlive && params.liveProcessVerified && params.liveVersion
    ? compareImcodesVersions(params.liveVersion, params.bundledVersion)
    : null;
  if (liveCmp !== null && liveCmp > 0) {
    return {
      shouldSkipAsUpToDate: true,
      shouldRewriteLauncher: false,
      effectiveVersion: params.liveVersion,
      detail: 'running_newer_than_bundled',
    };
  }
  const targetCmp = params.launcherTargetVersion
    ? compareImcodesVersions(params.launcherTargetVersion, params.bundledVersion)
    : null;
  if (targetCmp !== null && targetCmp > 0 && (!params.isAlive || !params.liveProcessVerified || !params.liveVersion)) {
    return {
      shouldSkipAsUpToDate: true,
      shouldRewriteLauncher: false,
      effectiveVersion: params.launcherTargetVersion,
      detail: 'launcher_newer_than_bundled',
    };
  }

  // Rule 2: Compute effective version (live verified > launcher package.json > stale runtime meta).
  const effectiveVersion = (params.isAlive && params.liveProcessVerified && params.liveVersion)
    ? params.liveVersion
    : (params.launcherTargetVersion ?? params.metaFallbackVersion);
  const cmp = effectiveVersion ? compareImcodesVersions(effectiveVersion, params.bundledVersion) : null;
  const isOlder = cmp !== null && cmp < 0;
  const isEqual = cmp !== null && cmp === 0;

  // Rule 3: Alive and already up to date (equal or unreported version) on valid non-legacy launcher.
  if (params.isAlive && (isEqual || cmp === null) && !params.isLegacySea && !params.missingTarget) {
    return {
      shouldSkipAsUpToDate: true,
      shouldRewriteLauncher: false,
      effectiveVersion,
    };
  }

  // Rule 4: Stopped or older or legacy SEA or missing target -> restart, rewriting when pointing outside current bundle.
  const shouldRewriteLauncher = params.isLegacySea
    || params.missingTarget
    || (params.pointsOutsideCurrentBundle && (isOlder || (!params.isAlive && !isEqual)));

  return {
    shouldSkipAsUpToDate: false,
    shouldRewriteLauncher,
    effectiveVersion,
  };
}

async function defaultInspectProcess(
  pid: number,
  platform: NodeJS.Platform,
  exec: BundledDaemonExecFn,
  timeoutMs: number,
): Promise<BundledDaemonProcessInfo | null> {
  if (platform === 'darwin') {
    const res = await exec('ps', ['-p', String(pid), '-o', 'command='], { timeoutMs });
    if (res.status !== 0) return null;
    const commandLine = res.stdout.trim();
    return commandLine ? { commandLine } : null;
  }
  if (platform === 'win32') {
    const res = await exec(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { [PSCustomObject]@{ ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine } | ConvertTo-Json -Compress }`,
      ],
      { timeoutMs },
    );
    if (res.status !== 0 || !res.stdout.trim()) return null;
    try {
      const parsed = JSON.parse(res.stdout.trim()) as { ExecutablePath?: unknown; CommandLine?: unknown };
      const commandLine = typeof parsed.CommandLine === 'string' ? parsed.CommandLine.trim() : '';
      const executablePath = typeof parsed.ExecutablePath === 'string' ? parsed.ExecutablePath.trim() : undefined;
      if (!commandLine && !executablePath) return null;
      return { commandLine, executablePath };
    } catch {
      return null;
    }
  }
  return null;
}

async function inspectWindowsScheduledTaskOwnership(
  taskName: string,
  vbsPath: string,
  exec: BundledDaemonExecFn,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<WindowsTaskOwnership> {
  const safeEnv: NodeJS.ProcessEnv = {
    ...env,
    IMCODES_SYNC_TASK_NAME: taskName,
    IMCODES_SYNC_VBS_PATH: vbsPath,
  };
  const res = await exec(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      [
        "$ErrorActionPreference = 'Stop';",
        "$svc = New-Object -ComObject 'Schedule.Service';",
        '$svc.Connect();',
        "$folder = $svc.GetFolder('\\');",
        'try { $task = $folder.GetTask($env:IMCODES_SYNC_TASK_NAME) } catch {',
        '  $ex = $_.Exception; while ($ex -ne $null) { if ($ex.HResult -eq -2147024894) { \'{"status":"missing"}\'; exit 0 }; $ex = $ex.InnerException };',
        '  \'{"status":"unavailable"}\'; exit 0',
        '};',
        '$def = $task.Definition;',
        '$actions = @($def.Actions);',
        '$act = if ($actions.Count -eq 1) { $actions[0] } else { $null };',
        '$cmd = if ($act -and $act.Path) { $act.Path.Trim().Trim(\'"\') } else { \'\' };',
        '$args = if ($act -and $act.Arguments) { $act.Arguments.Trim().Trim(\'"\') } else { \'\' };',
        '$expected = [IO.Path]::GetFullPath($env:IMCODES_SYNC_VBS_PATH);',
        '$isWscript = ($cmd -match \'^(?i)wscript(\\.exe)?$\') -or ($cmd -match \'(?i)\\\\wscript\\.exe$\');',
        '$sameVbs = $false;',
        'if ($args) { try { $sameVbs = [IO.Path]::GetFullPath($args).Equals($expected, [StringComparison]::OrdinalIgnoreCase) } catch {} }',
        'if ($actions.Count -ne 1 -or -not $isWscript -or -not $sameVbs) { \'{"status":"foreign"}\'; exit 0 }',
        'if (-not $def.Settings.Enabled) { \'{"status":"disabled"}\'; exit 0 }',
        '\'{"status":"owned"}\'',
      ].join(' '),
    ],
    { timeoutMs, env: safeEnv },
  );
  if (res.status !== 0 || !res.stdout.trim()) return { status: 'unavailable' };
  try {
    const parsed = JSON.parse(res.stdout.trim()) as { status?: unknown };
    if (
      parsed.status === 'missing'
      || parsed.status === 'owned'
      || parsed.status === 'foreign'
      || parsed.status === 'disabled'
    ) {
      return { status: parsed.status };
    }
  } catch {
    // Unparseable output fails safe as unavailable.
  }
  return { status: 'unavailable' };
}

async function runReconcileBundledDaemon(
  options: BundledDaemonSyncOptions,
): Promise<BundledDaemonSyncResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'win32') {
    return { action: 'skipped_unsupported_platform' };
  }

  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const imcodesHome = options.imcodesHome ?? resolveImcodesHomeDir(env, homeDir);
  const resourcesPath = options.resourcesPath ?? (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const timeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const stopWaitMs = options.stopWaitMs ?? DEFAULT_STOP_WAIT_MS;
  const checkExists = options.existsSync ?? existsSync;
  const readText = options.readFileSync ?? ((p: string, enc: 'utf8') => readFileSync(p, enc));
  const write = options.writeFileSync ?? ((p: string, data: string | Buffer, enc?: 'utf8', mode?: number) => {
    if (typeof data === 'string') {
      writeFileSync(p, data, { encoding: enc ?? 'utf8', ...(mode !== undefined ? { mode } : {}) });
    } else {
      writeFileSync(p, data, mode !== undefined ? { mode } : undefined);
    }
  });
  const ensureDir = options.mkdirSync ?? ((d: string, opts?: { recursive?: boolean }) => {
    mkdirSync(d, opts);
  });
  const rename = options.renameSync ?? renameSync;
  const getStat = options.statSync ?? ((p: string) => ({ mode: statSync(p).mode }));
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const exec = options.exec ?? defaultExec;
  const inspectProcess = options.inspectProcess
    ?? ((pid: number) => defaultInspectProcess(pid, platform, exec, timeoutMs));
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
  const p = pathOpsFor(platform);
  const defaultImcodesHome = p.join(homeDir, '.imcodes');

  if (!checkExists(p.join(imcodesHome, 'server.json'))) {
    return { action: 'skipped_unbound' };
  }

  const bundled = resolveBundledRuntime(resourcesPath, platform, checkExists, readText);
  if (!bundled || !resourcesPath) {
    return { action: 'skipped_no_bundled_runtime' };
  }

  if (
    checkExists(p.join(imcodesHome, UPGRADE_LOCK_DIR_NAME))
    || checkExists(p.join(imcodesHome, WINDOWS_UPGRADE_LOCK_NAME))
  ) {
    return { action: 'skipped_upgrade_in_progress', bundledVersion: bundled.version };
  }

  const meta = readDaemonRuntimeMeta(imcodesHome, platform, checkExists, readText);
  const rawPidAlive = meta.pid !== null ? isPidAlive(meta.pid) : false;

  if (platform === 'darwin') {
    const plistPath = options.plistPath ?? resolveDefaultLaunchAgentPlistPath(homeDir);
    if (!checkExists(plistPath)) {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'no_launch_agent' };
    }

    let xml: string;
    try {
      xml = readText(plistPath, 'utf8');
    } catch {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'plist_unreadable' };
    }
    const { programArguments } = parseLaunchAgentPlistPaths(xml);
    if (!programArguments || programArguments.length === 0) {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'plist_no_program_args' };
    }

    const plistHomeEnv = parseLaunchAgentHomeEnv(xml);
    if (plistHomeEnv && !sameNormalizedDir(plistHomeEnv, imcodesHome, 'darwin')) {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'plist_home_mismatch' };
    }

    const progKind = classifyDaemonLaunchTarget(programArguments[0]!, imcodesHome, resourcesPath);
    const secondArg = programArguments[1];
    const entryKind = progKind !== 'legacy_sea' && secondArg && /[\\/]/u.test(secondArg)
      ? classifyDaemonLaunchTarget(secondArg, imcodesHome, resourcesPath)
      : 'unknown';

    if (progKind === 'non_bundled' || entryKind === 'non_bundled') {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'plist_non_bundled' };
    }
    const isLegacySea = progKind === 'legacy_sea';
    const isBundled = progKind === 'bundled' || entryKind === 'bundled';
    if (!isLegacySea && !isBundled) {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'plist_unclassified' };
    }

    const label = parseLaunchAgentLabel(xml);
    const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
    const serviceTarget = `gui/${uid}/${label}`;

    // Verify loaded launchd service matches our disk plist and bundled ownership BEFORE touching it.
    const printRes = await exec('launchctl', ['print', serviceTarget], { timeoutMs });
    if (printRes.status === 0 && printRes.stdout.trim()) {
      const loaded = parseLaunchctlPrint(printRes.stdout);
      if (loaded.path && !sameNormalizedDir(loaded.path, plistPath, 'darwin')) {
        return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'loaded_service_path_mismatch' };
      }
      if (loaded.program) {
        const loadedProgKind = classifyDaemonLaunchTarget(loaded.program, imcodesHome, resourcesPath);
        if (loadedProgKind === 'non_bundled') {
          return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'loaded_service_non_bundled' };
        }
      }
      const loadedEntry = loaded.arguments[1];
      if (loadedEntry && /[\\/]/u.test(loadedEntry)) {
        const loadedEntryKind = classifyDaemonLaunchTarget(loadedEntry, imcodesHome, resourcesPath);
        if (loadedEntryKind === 'non_bundled') {
          return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'loaded_service_entry_non_bundled' };
        }
      }
    }

    // Verify live PID identity (reject PID reuse).
    let isAlive = false;
    let liveProcessVerified = false;
    if (rawPidAlive && meta.pid !== null) {
      const proc = await inspectProcess(meta.pid);
      if (proc && matchesVerifiedDaemonProcess(proc, imcodesHome, resourcesPath, programArguments)) {
        isAlive = true;
        liveProcessVerified = true;
      }
    }

    const missingTarget = !checkExists(programArguments[0]!)
      || Boolean(secondArg && /[\\/]/u.test(secondArg) && !checkExists(secondArg));
    const pointsOutsideCurrentBundle = !isTargetInsideCurrentBundle(programArguments[0]!, bundled.runtimeRoot)
      || Boolean(secondArg && /[\\/]/u.test(secondArg) && !isTargetInsideCurrentBundle(secondArg, bundled.runtimeRoot));
    const launcherTargetVersion = readLauncherTargetVersion(programArguments, 'darwin', checkExists, readText);

    const decision = decideBundledDaemonAction({
      isAlive,
      liveProcessVerified,
      liveVersion: liveProcessVerified ? meta.version : null,
      launcherTargetVersion,
      metaFallbackVersion: meta.version,
      bundledVersion: bundled.version,
      isLegacySea,
      missingTarget,
      pointsOutsideCurrentBundle,
    });

    if (decision.shouldSkipAsUpToDate) {
      return {
        action: 'up_to_date',
        bundledVersion: bundled.version,
        runningVersion: decision.effectiveVersion,
        ...(decision.detail ? { detail: decision.detail } : {}),
      };
    }

    if (decision.shouldRewriteLauncher) {
      const plannedArgs = [bundled.nodePath, bundled.bootstrapPath ?? bundled.entryPath, 'start', '--foreground'];
      const replaced = replacePlistProgramArguments(xml, plannedArgs);
      if (!replaced) {
        return {
          action: 'error',
          bundledVersion: bundled.version,
          runningVersion: decision.effectiveVersion,
          detail: 'plist_replace_failed',
        };
      }
      const pathDirs = [path.posix.dirname(bundled.nodePath), ...(bundled.binDir ? [bundled.binDir] : [])];
      const nextXml = ensurePlistPathEnv(replaced, pathDirs);
      let existingMode: number | undefined;
      try {
        existingMode = getStat(plistPath).mode & 0o777;
      } catch {
        existingMode = undefined;
      }
      const tmpPath = `${plistPath}.tmp-${process.pid}-${Date.now()}`;
      try {
        write(tmpPath, nextXml, 'utf8', existingMode);
        rename(tmpPath, plistPath);
      } catch (err) {
        return {
          action: 'error',
          bundledVersion: bundled.version,
          runningVersion: decision.effectiveVersion,
          detail: err instanceof Error ? err.message : 'plist_write_failed',
        };
      }

      await exec('launchctl', ['bootout', serviceTarget], { timeoutMs });
      let loadedOk = false;
      const bootRes = await exec('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { timeoutMs });
      if (bootRes.status === 0) {
        loadedOk = true;
      } else {
        await exec('launchctl', ['unload', plistPath], { timeoutMs });
        const loadRes = await exec('launchctl', ['load', plistPath], { timeoutMs });
        loadedOk = loadRes.status === 0;
      }
      if (!loadedOk) {
        // Roll back disk plist to previous XML so we never leave a broken half-updated launcher.
        try {
          const rbTmp = `${plistPath}.rb-${process.pid}-${Date.now()}`;
          write(rbTmp, xml, 'utf8', existingMode);
          rename(rbTmp, plistPath);
        } catch { /* best-effort rollback */ }
        return {
          action: 'error',
          bundledVersion: bundled.version,
          runningVersion: decision.effectiveVersion,
          detail: 'launchctl_reload_failed',
        };
      }
      options.onStateChanged?.();
      return {
        action: 'refreshed_and_restarted',
        bundledVersion: bundled.version,
        runningVersion: decision.effectiveVersion,
      };
    }

    const kickRes = await exec('launchctl', ['kickstart', '-k', serviceTarget], { timeoutMs });
    let restartedOk = kickRes.status === 0;
    if (!restartedOk) {
      await exec('launchctl', ['bootout', serviceTarget], { timeoutMs });
      const bootRes = await exec('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { timeoutMs });
      if (bootRes.status === 0) {
        restartedOk = true;
      } else {
        await exec('launchctl', ['unload', plistPath], { timeoutMs });
        const loadRes = await exec('launchctl', ['load', plistPath], { timeoutMs });
        restartedOk = loadRes.status === 0;
      }
    }
    if (!restartedOk) {
      return {
        action: 'error',
        bundledVersion: bundled.version,
        runningVersion: decision.effectiveVersion,
        detail: 'launchctl_restart_failed',
      };
    }
    options.onStateChanged?.();
    return {
      action: 'restarted',
      bundledVersion: bundled.version,
      runningVersion: decision.effectiveVersion,
    };
  }

  // Windows (win32)
  // Custom IMCODES_HOME uses a scoped Scheduled Task & isolated home; skip rather than touching default task/home.
  if (!sameNormalizedDir(imcodesHome, defaultImcodesHome, 'win32')) {
    return {
      action: 'skipped_non_bundled',
      bundledVersion: bundled.version,
      detail: 'custom_imcodes_home_unsupported',
    };
  }

  const watchdogPath = p.join(imcodesHome, 'daemon-watchdog.cmd');
  const vbsPath = p.join(imcodesHome, 'daemon-launcher.vbs');
  if (!checkExists(watchdogPath)) {
    return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'no_watchdog' };
  }

  let previousWatchdog: string;
  try {
    previousWatchdog = readText(watchdogPath, 'utf8');
  } catch {
    return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'watchdog_unreadable' };
  }
  const watchdogTargets = extractWindowsWatchdogLaunchTargets(previousWatchdog);
  if (watchdogTargets.length === 0) {
    return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'watchdog_no_targets' };
  }

  let watchdogHasLegacySea = false;
  let watchdogHasBundled = false;
  for (const target of watchdogTargets) {
    const kind = classifyDaemonLaunchTarget(target, imcodesHome, resourcesPath);
    if (kind === 'non_bundled') {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'watchdog_non_bundled' };
    }
    if (kind === 'legacy_sea') watchdogHasLegacySea = true;
    else if (kind === 'bundled') watchdogHasBundled = true;
  }
  if (!watchdogHasLegacySea && !watchdogHasBundled) {
    return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'win_unclassified' };
  }

  const taskOwnership = await inspectWindowsScheduledTaskOwnership(
    WINDOWS_TASK_NAME,
    vbsPath,
    exec,
    timeoutMs,
    env,
  );
  if (taskOwnership.status === 'foreign' || taskOwnership.status === 'disabled') {
    return {
      action: 'skipped_non_bundled',
      bundledVersion: bundled.version,
      detail: `windows_task_${taskOwnership.status}`,
    };
  }

  // Verify live PID identity (reject PID reuse).
  let isAlive = false;
  let liveProcessVerified = false;
  if (rawPidAlive && meta.pid !== null) {
    const proc = await inspectProcess(meta.pid);
    if (proc && matchesVerifiedDaemonProcess(proc, imcodesHome, resourcesPath, watchdogTargets)) {
      isAlive = true;
      liveProcessVerified = true;
    }
  }

  const isLegacySea = watchdogHasLegacySea;
  const missingTarget = watchdogTargets.some((t) => /^[A-Za-z]:\\/u.test(t) && !checkExists(t));
  const pointsOutsideCurrentBundle = watchdogTargets.some((t) => !isTargetInsideCurrentBundle(t, bundled.runtimeRoot));
  const launcherTargetVersion = readLauncherTargetVersion(watchdogTargets, 'win32', checkExists, readText);

  const decision = decideBundledDaemonAction({
    isAlive,
    liveProcessVerified,
    liveVersion: liveProcessVerified ? meta.version : null,
    launcherTargetVersion,
    metaFallbackVersion: meta.version,
    bundledVersion: bundled.version,
    isLegacySea,
    missingTarget,
    pointsOutsideCurrentBundle,
  });

  if (decision.shouldSkipAsUpToDate) {
    return {
      action: 'up_to_date',
      bundledVersion: bundled.version,
      runningVersion: decision.effectiveVersion,
      ...(decision.detail ? { detail: decision.detail } : {}),
    };
  }

  // Stop ONLY exact verified daemon executables + entries (plus verified watchdog cmd.exe when rewriting).
  // Never bulk-kill sibling processes (e.g., OpenCode / MCP helpers) under daemon-runtime/bin.
  const verifiedExeSet = [...new Set([
    bundled.nodePath,
    p.join(resourcesPath, 'imcodes.exe'),
    ...watchdogTargets.filter((t) => /(?:node|imcodes)\.exe$/iu.test(t)),
  ])];
  const verifiedEntrySet = [...new Set([
    bundled.entryPath,
    ...watchdogTargets.filter((t) => /dist[\\/]src[\\/]index\.js$/iu.test(t) || /bin[\\/]imcodes-launch\.mjs$/iu.test(t)),
  ])];

  const stopEnv: NodeJS.ProcessEnv = {
    ...env,
    IMCODES_SYNC_EXES_JSON: JSON.stringify(verifiedExeSet),
    IMCODES_SYNC_ENTRIES_JSON: JSON.stringify(verifiedEntrySet),
    IMCODES_SYNC_WATCHDOG_PATH: decision.shouldRewriteLauncher ? watchdogPath : '',
    IMCODES_SYNC_WAIT_MS: String(stopWaitMs),
  };
  const stopRes = await exec(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      [
        '$ErrorActionPreference = "SilentlyContinue";',
        '$exes = @(ConvertFrom-Json $env:IMCODES_SYNC_EXES_JSON);',
        '$entries = @(ConvertFrom-Json $env:IMCODES_SYNC_ENTRIES_JSON);',
        '$wd = $env:IMCODES_SYNC_WATCHDOG_PATH;',
        '$waitMs = 3000; [void][int]::TryParse($env:IMCODES_SYNC_WAIT_MS, [ref]$waitMs);',
        'function Get-MatchedDaemonPids {',
        '  $ids = @();',
        '  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {',
        '    $ep = if ($_.ExecutablePath) { $_.ExecutablePath } else { "" };',
        '    $cl = if ($_.CommandLine) { $_.CommandLine } else { "" };',
        '    $hit = $false;',
        '    if ($wd -and $_.Name -ieq "cmd.exe" -and $cl.IndexOf($wd, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $hit = $true }',
        '    if (-not $hit -and $ep) {',
        '      $exeOk = $exes | Where-Object { $ep.Equals($_, [StringComparison]::OrdinalIgnoreCase) };',
        '      if ($exeOk) {',
        '        if ($ep.EndsWith("\\imcodes.exe", [StringComparison]::OrdinalIgnoreCase)) {',
        '          if ($cl -match "(?i)(^|\\s)start(\\s|$)") { $hit = $true }',
        '        } else {',
        '          $entryOk = $entries | Where-Object { $cl.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 };',
        '          if ($entryOk -and $cl -match "(?i)(^|\\s)start(\\s|$)") { $hit = $true }',
        '        }',
        '      }',
        '    }',
        '    if ($hit) { $ids += [int]$_.ProcessId }',
        '  };',
        '  return $ids',
        '}',
        '$initial = @(Get-MatchedDaemonPids);',
        'foreach ($id in $initial) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }',
        '$deadline = (Get-Date).AddMilliseconds($waitMs);',
        '$remaining = @(Get-MatchedDaemonPids);',
        'while ($remaining.Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 150; $remaining = @(Get-MatchedDaemonPids) }',
        'if ($remaining.Count -gt 0) { Write-Output "STILL_RUNNING=1"; exit 2 }',
        'Write-Output "STOPPED_CLEAN=1"',
      ].join(' '),
    ],
    { timeoutMs, env: stopEnv },
  );
  if (stopRes.status !== 0 || stopRes.stdout.includes('STILL_RUNNING=1')) {
    return {
      action: 'error',
      bundledVersion: bundled.version,
      runningVersion: decision.effectiveVersion,
      detail: 'stale_daemon_still_running',
    };
  }

  let previousVbs: string | null = null;
  const needVbsRewrite = decision.shouldRewriteLauncher && (!checkExists(vbsPath) || isLegacySea || missingTarget);
  if (decision.shouldRewriteLauncher) {
    try {
      ensureDir(imcodesHome, { recursive: true });
      const wdTmp = `${watchdogPath}.tmp-${process.pid}-${Date.now()}`;
      write(wdTmp, renderBundledWatchdogCmd(bundled), 'utf8');
      rename(wdTmp, watchdogPath);
      if (needVbsRewrite) {
        if (checkExists(vbsPath)) {
          try { previousVbs = readText(vbsPath, 'utf8'); } catch { previousVbs = null; }
        }
        const vbsTmp = `${vbsPath}.tmp-${process.pid}-${Date.now()}`;
        write(vbsTmp, encodeBundledVbsUtf16(watchdogPath));
        rename(vbsTmp, vbsPath);
      }
    } catch (err) {
      // Best-effort restore of previous launcher files so we never leave a broken launch chain.
      try {
        const rbTmp = `${watchdogPath}.rb-${process.pid}-${Date.now()}`;
        write(rbTmp, previousWatchdog, 'utf8');
        rename(rbTmp, watchdogPath);
        if (previousVbs !== null) {
          const rbVbs = `${vbsPath}.rb-${process.pid}-${Date.now()}`;
          write(rbVbs, previousVbs, 'utf8');
          rename(rbVbs, vbsPath);
        }
      } catch { /* ignore rollback error */ }
      return {
        action: 'error',
        bundledVersion: bundled.version,
        runningVersion: decision.effectiveVersion,
        detail: err instanceof Error ? err.message : 'launcher_write_failed',
      };
    }
  }

  let started = false;
  if (taskOwnership.status === 'owned') {
    const runTaskRes = await exec('schtasks', ['/Run', '/TN', WINDOWS_TASK_NAME], { timeoutMs, env });
    started = runTaskRes.status === 0;
  }
  if (!started) {
    const fallbackRes = checkExists(vbsPath)
      ? await spawnDetached('wscript.exe', [vbsPath], { env })
      : await spawnDetached(bundled.nodePath, [bundled.entryPath, 'start', '--foreground'], { env });
    started = fallbackRes !== false;
  }
  if (!started) {
    if (decision.shouldRewriteLauncher) {
      try {
        const rbTmp = `${watchdogPath}.rb-${process.pid}-${Date.now()}`;
        write(rbTmp, previousWatchdog, 'utf8');
        rename(rbTmp, watchdogPath);
        if (previousVbs !== null) {
          const rbVbs = `${vbsPath}.rb-${process.pid}-${Date.now()}`;
          write(rbVbs, previousVbs, 'utf8');
          rename(rbVbs, vbsPath);
        }
      } catch { /* ignore rollback error */ }
    }
    return {
      action: 'error',
      bundledVersion: bundled.version,
      runningVersion: decision.effectiveVersion,
      detail: 'windows_start_failed',
    };
  }

  options.onStateChanged?.();
  return {
    action: decision.shouldRewriteLauncher ? 'refreshed_and_restarted' : 'restarted',
    bundledVersion: bundled.version,
    runningVersion: decision.effectiveVersion,
  };
}

/**
 * Asynchronously reconcile a bound PC App-managed bundled daemon on startup.
 * Single-flight per `imcodesHome`, fail-safe (never throws), and strictly
 * refuses to touch global `npm i -g imcodes` daemons, dev checkouts, newer
 * R2-upgraded runtimes, custom IMCODES_HOME tasks, or active in-flight upgrades.
 */
export async function reconcileBundledDaemonOnStartup(
  options: BundledDaemonSyncOptions = {},
): Promise<BundledDaemonSyncResult> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const imcodesHome = options.imcodesHome ?? resolveImcodesHomeDir(env, homeDir);
  const key = path.resolve(imcodesHome);

  const existing = inFlightByHome.get(key);
  if (existing) return existing;

  const task = runReconcileBundledDaemon(options)
    .catch((err): BundledDaemonSyncResult => ({
      action: 'error',
      detail: err instanceof Error ? err.message : String(err),
    }))
    .finally(() => {
      inFlightByHome.delete(key);
    });
  inFlightByHome.set(key, task);
  return task;
}
