import path from 'node:path';
import { compareImcodesVersions, parseImcodesVersion } from './shared-imcodes-version.js';
import { xmlEscapeText } from './shared-macos-daemon-launch.js';

export interface BundledDaemonExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface BundledDaemonProcessInfo {
  commandLine: string;
  executablePath?: string;
  startToken?: string;
  creationTicks?: string;
  creationDate?: string;
}

export interface BundledRuntimeInfo {
  runtimeRoot: string;
  version: string;
  nodePath: string;
  entryPath: string;
  bootstrapPath?: string;
  binDir?: string;
}

export interface DaemonRuntimeMeta {
  pid: number | null;
  runtimePid: number | null;
  lockPid: number | null;
  pidConflict: boolean;
  startToken: string | null;
  startedAt: number | null;
  version: string | null;
}

export type OwnershipKind = 'bundled' | 'legacy_sea' | 'non_bundled' | 'unknown';
export type LiveProcessClassification = 'owned' | 'foreign' | 'unrelated';

export interface MacosLoadedServiceInfo {
  loaded: boolean;
  path?: string;
  program?: string;
  arguments: string[];
  state?: string;
  pid?: number;
}

export interface SyncVersionDecision {
  shouldSkipAsUpToDate: boolean;
  shouldRewriteLauncher: boolean;
  effectiveVersion: string | null;
  detail?: string;
}

export type AcquireLockResult = 'acquired' | 'busy' | 'owner_write_failed';

export const DEFAULT_LAUNCH_AGENT_LABEL = 'imcodes.daemon';
export const LOCK_OWNER_FILE_NAME = 'owner.json';

export function normalizeForMatch(rawPath: string): string {
  return rawPath.trim().replace(/^["']|["']$/g, '').replaceAll('\\', '/').toLowerCase();
}

export function isAbsoluteLaunchPath(raw: string): boolean {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '');
  return trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(trimmed);
}

export function tokenizeCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

export function pathOpsFor(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function sameNormalizedDir(a: string, b: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    const na = path.win32.resolve(a.replaceAll('/', '\\')).replace(/\\+$/u, '').toLowerCase();
    const nb = path.win32.resolve(b.replaceAll('/', '\\')).replace(/\\+$/u, '').toLowerCase();
    return na === nb;
  }
  return path.posix.resolve(a).replace(/\/+$/u, '') === path.posix.resolve(b).replace(/\/+$/u, '');
}

export function resolveBundledRuntime(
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

export function readDaemonRuntimeMeta(
  imcodesHome: string,
  platform: NodeJS.Platform,
  checkExists: (filePath: string) => boolean,
  readText: (filePath: string, encoding: 'utf8') => string,
): DaemonRuntimeMeta {
  const p = pathOpsFor(platform);
  const metaPath = p.join(imcodesHome, 'daemon-runtime.json');
  let runtimePid: number | null = null;
  let lockPid: number | null = null;
  let startToken: string | null = null;
  let startedAt: number | null = null;
  let version: string | null = null;

  if (checkExists(metaPath)) {
    try {
      const parsed = JSON.parse(readText(metaPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        runtimePid = parsed.pid;
      }
      if (typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)) {
        startedAt = parsed.startedAt;
      }
      if (typeof parsed.version === 'string' && parseImcodesVersion(parsed.version) !== null) {
        version = parsed.version.trim();
      }
    } catch {
      // Malformed runtime metadata falls through to daemon.lock.json / daemon.pid.
    }
  }

  const lockMetaPath = p.join(imcodesHome, 'daemon.lock.json');
  if (checkExists(lockMetaPath)) {
    try {
      const parsed = JSON.parse(readText(lockMetaPath, 'utf8')) as { pid?: unknown; startToken?: unknown };
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        lockPid = parsed.pid;
      }
      if (typeof parsed.startToken === 'string' && parsed.startToken.trim()) {
        startToken = parsed.startToken.trim();
      }
    } catch {
      // Ignore unreadable daemon.lock.json.
    }
  }

  let pid: number | null = lockPid ?? runtimePid;
  const pidConflict = runtimePid !== null && lockPid !== null && runtimePid !== lockPid;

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

  return { pid, runtimePid, lockPid, pidConflict, startToken, startedAt, version };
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

/**
 * Resolve the target version from the launcher's actual entry package FIRST
 * (e.g., `current/package/package.json` adjacent to `dist/src/index.js` or
 * `bin/imcodes-launch.mjs`), before falling back to outer runtime root metadata.
 */
export function readLauncherTargetVersion(
  targets: readonly string[],
  platform: NodeJS.Platform,
  checkExists: (filePath: string) => boolean,
  readText: (filePath: string, encoding: 'utf8') => string,
): string | null {
  const p = pathOpsFor(platform);
  const primaryEntryPkgs: string[] = [];
  const fallbackRootPkgs: string[] = [];

  for (const target of targets) {
    const trimmed = target.trim();
    if (!trimmed || !isAbsoluteLaunchPath(trimmed)) continue;
    const norm = normalizeForMatch(trimmed);
    if (norm.endsWith('/dist/src/index.js')) {
      primaryEntryPkgs.push(p.join(p.dirname(trimmed), '..', '..', 'package.json'));
    } else if (norm.endsWith('/bin/imcodes-launch.mjs')) {
      primaryEntryPkgs.push(p.join(p.dirname(trimmed), '..', 'package.json'));
    }
    const currentMatch = /(.+?\/daemon-runtime\/(?:current|releases\/[^/]+))(?:\/|$)/iu.exec(norm);
    if (currentMatch) {
      const prefix = trimmed.slice(0, currentMatch[1]!.length);
      fallbackRootPkgs.push(p.join(prefix, 'package', 'package.json'));
    } else {
      const rtMatch = /(.+?\/daemon-runtime)(?:\/|$)/iu.exec(norm);
      if (rtMatch) {
        const prefix = trimmed.slice(0, rtMatch[1]!.length);
        fallbackRootPkgs.push(p.join(prefix, 'package', 'package.json'));
      }
    }
  }

  for (const candidate of [...new Set([...primaryEntryPkgs, ...fallbackRootPkgs])]) {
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

export function parseLaunchAgentLabel(xml: string): string {
  const match = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/u.exec(xml);
  return match?.[1]?.trim() || DEFAULT_LAUNCH_AGENT_LABEL;
}

export function parseLaunchAgentHomeEnv(xml: string): string | null {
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

export function parseLaunchctlPrint(stdout: string): MacosLoadedServiceInfo {
  const info: MacosLoadedServiceInfo = { loaded: true, arguments: [] };
  const pathMatch = /^\s*path\s*=\s*(.+)$/mu.exec(stdout);
  if (pathMatch) info.path = pathMatch[1]!.trim();
  const progMatch = /^\s*program\s*=\s*(.+)$/mu.exec(stdout);
  if (progMatch) info.program = progMatch[1]!.trim();
  const stateMatch = /^\s*state\s*=\s*(.+)$/mu.exec(stdout);
  if (stateMatch) info.state = stateMatch[1]!.trim();
  const pidMatch = /^\s*pid\s*=\s*(\d+)$/mu.exec(stdout);
  if (pidMatch) info.pid = Number(pidMatch[1]!);
  const argsMatch = /^\s*arguments\s*=\s*\{([\s\S]*?)\}/mu.exec(stdout);
  if (argsMatch) {
    info.arguments = argsMatch[1]!
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  return info;
}

export function isLaunchctlNotLoaded(res: BundledDaemonExecResult): boolean {
  if (res.status === 0) return false;
  const combined = `${res.stderr}\n${res.stdout}`;
  return (
    /could not find service/iu.test(combined)
    || /no such process/iu.test(combined)
    || res.status === 113
  );
}

export function isTargetInsideCurrentBundle(target: string, runtimeRoot: string): boolean {
  const normTarget = normalizeForMatch(target);
  const normRoot = normalizeForMatch(runtimeRoot).replace(/\/+$/u, '');
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

export function ensurePlistPathEnv(xml: string, dirsToEnsure: string[]): string {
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

export function extractWindowsWatchdogLaunchTargets(content: string): string[] {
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
    const tokens = tokenizeCommandLine(rest);
    for (const token of tokens) {
      if (token.toLowerCase() === 'start' || token.startsWith('--')) continue;
      targets.push(token);
    }
  }
  return targets;
}

export function renderBundledWatchdogCmd(bundled: BundledRuntimeInfo): string {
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

export function encodeBundledVbsUtf16(watchdogPath: string): Buffer {
  const vbs = `On Error Resume Next\r\nSet WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run """${watchdogPath}""", 0, True\r\n`;
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vbs, 'utf16le')]);
}

/**
 * Strictly classify a live process using ONLY absolute resolved program/entry tokens
 * (never verbs like `start`, flags like `--foreground`, or substring hits).
 * Distinguishes:
 *   - 'owned': verified bundled or legacy SEA daemon for this machine
 *   - 'foreign': active global npm / dev checkout imcodes daemon -> MUST ABORT
 *   - 'unrelated': recycled PID belonging to some unrelated app -> treat as stopped
 */
export function classifyLiveProcess(
  proc: BundledDaemonProcessInfo,
  imcodesHome: string,
  resourcesPath: string,
): LiveProcessClassification {
  const tokens = tokenizeCommandLine(proc.commandLine);
  const program = (proc.executablePath?.trim() || tokens[0] || '').trim();
  const entryToken = tokens[1]?.trim() || '';
  const hasStartVerb = tokens.slice(1).some((tok) => tok.toLowerCase() === 'start');
  const looksLikeImcodesDaemon = hasStartVerb && (
    /\/imcodes(?:\.exe)?$/iu.test(normalizeForMatch(program))
    || /\/dist\/src\/index\.js$/iu.test(normalizeForMatch(entryToken))
    || /\/bin\/imcodes-launch\.mjs$/iu.test(normalizeForMatch(entryToken))
    || normalizeForMatch(entryToken).includes('/node_modules/imcodes/')
  );

  if (!looksLikeImcodesDaemon) return 'unrelated';
  if (!isAbsoluteLaunchPath(program)) return 'foreign';

  const progKind = classifyDaemonLaunchTarget(program, imcodesHome, resourcesPath);
  if (progKind === 'legacy_sea') return 'owned';
  if (progKind !== 'bundled') return 'foreign';

  if (!entryToken || !isAbsoluteLaunchPath(entryToken)) return 'foreign';
  const entryKind = classifyDaemonLaunchTarget(entryToken, imcodesHome, resourcesPath);
  return entryKind === 'bundled' ? 'owned' : 'foreign';
}

/**
 * Shared strict version-first decision across macOS & Windows:
 * 1. INDEPENDENTLY protect any newer launcher target on disk (> bundled), even when an older live process is running.
 * 2. Strictly protect any newer verified live process (> bundled), even when launcher target is missing/legacy SEA.
 * 3. When stopped or older (< bundled), ALWAYS rewrite launcher pointing outside current bundle.
 */
export function decideBundledDaemonAction(params: {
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
  // Rule 1a: Newer disk launcher target ALWAYS wins (never downgrade even if old PID is still alive!).
  const targetCmp = params.launcherTargetVersion
    ? compareImcodesVersions(params.launcherTargetVersion, params.bundledVersion)
    : null;
  if (targetCmp !== null && targetCmp > 0) {
    return {
      shouldSkipAsUpToDate: true,
      shouldRewriteLauncher: false,
      effectiveVersion: params.launcherTargetVersion,
      detail: 'launcher_newer_than_bundled',
    };
  }

  // Rule 1b: Newer live verified process ALWAYS wins (even if launcher target is missing/legacy SEA!).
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

  const effectiveVersion = (params.isAlive && params.liveProcessVerified && params.liveVersion)
    ? params.liveVersion
    : (params.launcherTargetVersion ?? params.metaFallbackVersion);
  const cmp = effectiveVersion ? compareImcodesVersions(effectiveVersion, params.bundledVersion) : null;
  const isOlder = cmp !== null && cmp < 0;
  const isEqual = cmp !== null && cmp === 0;

  if (params.isAlive && (isEqual || cmp === null) && !params.isLegacySea && !params.missingTarget) {
    return {
      shouldSkipAsUpToDate: true,
      shouldRewriteLauncher: false,
      effectiveVersion,
    };
  }

  const shouldRewriteLauncher = params.isLegacySea
    || params.missingTarget
    || (params.pointsOutsideCurrentBundle && (isOlder || (!params.isAlive && !isEqual)));

  return {
    shouldSkipAsUpToDate: false,
    shouldRewriteLauncher,
    effectiveVersion,
  };
}

export type StartTokenMatchResult = 'ok' | 'no_token' | 'missing_live' | 'mismatch';

/**
 * Extract canonical decimal ticks string from a `windows:<ticks>` token.
 */
export function extractWindowsStartTicks(token: string | null | undefined): string {
  if (typeof token !== 'string') return '';
  const match = /^windows:(\d+)$/u.exec(token.trim());
  return match ? match[1]! : '';
}

/**
 * Verify a recorded `daemon.lock.json` `startToken` against the live OS process
 * identity (matching `src/daemon/daemon-lock-identity.mjs` canonical formats:
 * `windows:<utc-ticks>` on win32, `ps:<normalized-lstart>` on darwin).
 * Fails closed on missing live token or any scheme/value mismatch.
 */
export function verifyStartTokenMatch(
  recordedStartToken: string | null,
  proc: BundledDaemonProcessInfo,
  platform: NodeJS.Platform,
): StartTokenMatchResult {
  const recorded = recordedStartToken?.trim() || '';
  if (!recorded) return 'no_token';

  let observed = proc.startToken?.trim() || '';
  if (!observed && platform === 'win32') {
    const ticks = proc.creationTicks?.trim() || '';
    if (/^\d+$/u.test(ticks)) {
      observed = `windows:${ticks}`;
    }
  }
  if (!observed) return 'missing_live';
  return observed === recorded ? 'ok' : 'mismatch';
}

/**
 * Build the PowerShell script used to inspect a live Windows process with exact
 * `StartTime.ToUniversalTime().Ticks` string (matching daemon-lock-identity.mjs).
 */
export function buildWindowsInspectProcessScript(pid: number): string {
  return [
    `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction SilentlyContinue;`,
    'if ($p) {',
    `  $ticks = try { (Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString() } catch { '' };`,
    "  $cd = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { '' };",
    '  [PSCustomObject]@{ ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine; CreationTicks = $ticks; CreationDate = $cd } | ConvertTo-Json -Compress',
    '}',
  ].join(' ');
}

/**
 * Build the PowerShell script used to stop a verified Windows bundled daemon
 * instance (strictly bound to `CreationTicks` or `CreationDate` with zero
 * missing-timestamp bypass) plus exact `cmd.exe /c` watchdog processes.
 * Uses single-quoted regex literals so PowerShell parses cleanly with zero `\"`.
 */
export function buildWindowsStopDaemonScript(): string {
  return [
    "$ErrorActionPreference = 'SilentlyContinue';",
    '$targetPid = 0; [void][int]::TryParse($env:IMCODES_SYNC_TARGET_PID, [ref]$targetPid);',
    "$targetTicks = if ($env:IMCODES_SYNC_TARGET_TICKS) { $env:IMCODES_SYNC_TARGET_TICKS.Trim() } else { '' };",
    "$targetCreated = if ($env:IMCODES_SYNC_TARGET_CREATED) { $env:IMCODES_SYNC_TARGET_CREATED.Trim() } else { '' };",
    '$wd = $env:IMCODES_SYNC_WATCHDOG_PATH;',
    "$wdFull = if ($wd) { try { [IO.Path]::GetFullPath($wd) } catch { '' } } else { '' };",
    '$waitMs = 3000; [void][int]::TryParse($env:IMCODES_SYNC_WAIT_MS, [ref]$waitMs);',
    'function Test-ExactWatchdogCmd($cl) {',
    '  if (-not $wdFull -or -not $cl) { return $false }',
    '  $m = [regex]::Match($cl, \'(?i)(?:^|\\s)/[ck]\\s+(?:"{1,2}([^"]+)"|([^\\s"]+))\');',
    '  if (-not $m.Success) { return $false }',
    '  $scriptArg = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value };',
    '  try { return [IO.Path]::GetFullPath($scriptArg).Equals($wdFull, [StringComparison]::OrdinalIgnoreCase) } catch { return $false }',
    '}',
    'function Get-ProcIdentity($procId, $cimProc) {',
    "  $ticks = try { (Get-Process -Id $procId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString() } catch { '' };",
    "  $cd = if ($cimProc -and $cimProc.CreationDate) { $cimProc.CreationDate.ToUniversalTime().ToString('o') } else { '' };",
    '  return [PSCustomObject]@{ Id = [int]$procId; Ticks = $ticks; Created = $cd }',
    '}',
    'function Test-SameIdentity($expected, $actual) {',
    "  if ($expected.Ticks -ne '') { return ($actual.Ticks -ne '' -and $actual.Ticks -eq $expected.Ticks) }",
    "  if ($expected.Created -ne '') { return ($actual.Created -ne '' -and $actual.Created -eq $expected.Created) }",
    '  return $false',
    '}',
    'function Get-MatchedDaemonProcs {',
    '  $list = @();',
    '  if ($wdFull) {',
    "    Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" -ErrorAction SilentlyContinue | ForEach-Object {",
    '      if (Test-ExactWatchdogCmd $_.CommandLine) {',
    '        $idObj = Get-ProcIdentity $_.ProcessId $_;',
    "        if ($idObj.Ticks -ne '' -or $idObj.Created -ne '') { $list += $idObj }",
    '      }',
    '    }',
    '  }',
    "  if ($targetPid -gt 0 -and ($targetTicks -ne '' -or $targetCreated -ne '')) {",
    '    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$targetPid" -ErrorAction SilentlyContinue;',
    '    if ($proc) {',
    '      $idObj = Get-ProcIdentity $proc.ProcessId $proc;',
    '      $expected = [PSCustomObject]@{ Id = $targetPid; Ticks = $targetTicks; Created = $targetCreated };',
    '      if (Test-SameIdentity $expected $idObj) { $list += $idObj }',
    '    }',
    '  }',
    '  return $list',
    '}',
    '$initial = @(Get-MatchedDaemonProcs);',
    'foreach ($item in $initial) {',
    '  $cur = Get-CimInstance Win32_Process -Filter "ProcessId=$($item.Id)" -ErrorAction SilentlyContinue;',
    '  if (-not $cur) { continue }',
    '  $curId = Get-ProcIdentity $cur.ProcessId $cur;',
    '  if (Test-SameIdentity $item $curId) {',
    '    Stop-Process -Id $item.Id -Force -ErrorAction SilentlyContinue',
    '  }',
    '}',
    '$deadline = (Get-Date).AddMilliseconds($waitMs);',
    '$remaining = @(Get-MatchedDaemonProcs);',
    'while ($remaining.Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 150; $remaining = @(Get-MatchedDaemonProcs) }',
    "if ($remaining.Count -gt 0) { Write-Output 'STILL_RUNNING=1'; exit 2 }",
    "Write-Output 'STOPPED_CLEAN=1'",
  ].join(' ');
}

export function tryAcquireLockDir(params: {
  lockDirPath: string;
  token: string;
  mkdir: (d: string, opts?: { recursive?: boolean }) => void;
  rmdir: (d: string) => void;
  write: (f: string, data: string | Buffer, enc?: 'utf8', mode?: number) => void;
  rename: (oldPath: string, newPath: string) => void;
  rm: (target: string, opts?: { recursive?: boolean; force?: boolean }) => void;
  joinFn: (...parts: string[]) => string;
}): AcquireLockResult {
  // Stage the complete owner record outside the lock directory FIRST so a
  // zero-byte or partial write failure never leaves a non-empty blocking lock dir.
  const tmpOwnerPath = `${params.lockDirPath}.owner-${params.token}.tmp`;
  const payload = JSON.stringify({ token: params.token, pid: process.pid, owner: 'pc-app-bundled-daemon-sync' });
  try {
    params.write(tmpOwnerPath, payload, 'utf8');
  } catch {
    try {
      params.rm(tmpOwnerPath, { force: true });
    } catch {
      // Best-effort cleanup of our own unique temp file only.
    }
    return 'owner_write_failed';
  }

  try {
    params.mkdir(params.lockDirPath, { recursive: false });
  } catch {
    try {
      params.rm(tmpOwnerPath, { force: true });
    } catch {
      // Best-effort cleanup of our own unique temp file only.
    }
    return 'busy';
  }

  try {
    params.rename(tmpOwnerPath, params.joinFn(params.lockDirPath, LOCK_OWNER_FILE_NAME));
  } catch {
    try {
      params.rm(tmpOwnerPath, { force: true });
    } catch {
      // Best-effort cleanup of our own unique temp file only.
    }
    // owner.json was never moved inside lockDirPath; non-recursive rmdir removes
    // it ONLY if still empty (preserves any concurrent replacement lock dir).
    try {
      params.rmdir(params.lockDirPath);
    } catch {
      // Never force-remove a non-empty directory.
    }
    return 'owner_write_failed';
  }

  return 'acquired';
}

export function releaseOwnedLockDir(params: {
  lockDirPath: string;
  token: string;
  exists: (f: string) => boolean;
  readText: (f: string, enc: 'utf8') => string;
  rm: (target: string, opts?: { recursive?: boolean; force?: boolean }) => void;
  joinFn: (...parts: string[]) => string;
}): void {
  try {
    const ownerFile = params.joinFn(params.lockDirPath, LOCK_OWNER_FILE_NAME);
    if (!params.exists(ownerFile)) return;
    const parsed = JSON.parse(params.readText(ownerFile, 'utf8')) as { token?: unknown };
    if (parsed.token !== params.token) return;
    params.rm(params.lockDirPath, { recursive: true, force: true });
  } catch {
    // Never delete a lock whose ownership cannot be confirmed.
  }
}

export function restoreBinaryFile(params: {
  targetPath: string;
  previousBytes: Buffer | null;
  existedBefore: boolean;
  mode?: number;
  write: (f: string, data: string | Buffer, enc?: 'utf8', mode?: number) => void;
  rename: (oldPath: string, newPath: string) => void;
  rm: (target: string, opts?: { recursive?: boolean; force?: boolean }) => void;
}): void {
  try {
    if (!params.existedBefore) {
      params.rm(params.targetPath, { force: true });
      return;
    }
    if (params.previousBytes === null) return;
    const rbTmp = `${params.targetPath}.rb-${process.pid}-${Date.now()}`;
    params.write(rbTmp, params.previousBytes, undefined, params.mode);
    params.rename(rbTmp, params.targetPath);
  } catch {
    // Best-effort rollback.
  }
}
