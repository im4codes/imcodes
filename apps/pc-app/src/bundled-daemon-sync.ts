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

export type BundledDaemonExecFn = (
  file: string,
  args: string[],
  options: { timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<BundledDaemonExecResult>;

export type BundledDaemonSpawnDetachedFn = (
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv },
) => void;

export interface BundledDaemonSyncOptions {
  platform?: NodeJS.Platform;
  resourcesPath?: string;
  imcodesHome?: string;
  homeDir?: string;
  plistPath?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  commandTimeoutMs?: number;
  existsSync?: (filePath: string) => boolean;
  readFileSync?: (filePath: string, encoding: 'utf8') => string;
  writeFileSync?: (filePath: string, data: string | Buffer, encoding?: 'utf8', mode?: number) => void;
  mkdirSync?: (dirPath: string, options?: { recursive?: boolean }) => void;
  renameSync?: (oldPath: string, newPath: string) => void;
  statSync?: (filePath: string) => { mode: number };
  isPidAlive?: (pid: number) => boolean;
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
  explicitPaths: string[];
}

type OwnershipKind = 'bundled' | 'legacy_sea' | 'non_bundled' | 'unknown';

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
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
): void {
  const child = spawn(file, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: options.env,
  });
  child.on('error', () => { /* ignore detached fallback spawn failure */ });
  child.unref();
}

function normalizeForMatch(rawPath: string): string {
  return rawPath.trim().replace(/^["']|["']$/g, '').replaceAll('\\', '/').toLowerCase();
}

function pathOpsFor(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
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
  const explicitPaths: string[] = [];

  if (checkExists(metaPath)) {
    try {
      const parsed = JSON.parse(readText(metaPath, 'utf8')) as Record<string, unknown>;
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        pid = parsed.pid;
      }
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        version = parsed.version.trim();
      }
      for (const key of ['runtimePath', 'nodePath', 'entryPath', 'execPath', 'program']) {
        const value = parsed[key];
        if (typeof value === 'string' && value.trim()) {
          explicitPaths.push(value.trim());
        }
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

  return { pid, version, explicitPaths };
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

function classifyMetaExplicitPaths(
  meta: DaemonRuntimeMeta,
  imcodesHome: string,
  resourcesPath: string,
): OwnershipKind {
  if (meta.explicitPaths.length === 0) return 'unknown';
  let sawLegacy = false;
  let sawBundled = false;
  for (const candidate of meta.explicitPaths) {
    const kind = classifyDaemonLaunchTarget(candidate, imcodesHome, resourcesPath);
    if (kind === 'non_bundled') return 'non_bundled';
    if (kind === 'legacy_sea') sawLegacy = true;
    else if (kind === 'bundled') sawBundled = true;
  }
  if (sawLegacy) return 'legacy_sea';
  if (sawBundled) return 'bundled';
  return 'unknown';
}

function parseLaunchAgentLabel(xml: string): string {
  const match = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/u.exec(xml);
  return match?.[1]?.trim() || DEFAULT_LAUNCH_AGENT_LABEL;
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

function needsRestartDecision(params: {
  isAlive: boolean;
  runningVersion: string | null;
  bundledVersion: string;
  isLegacySea: boolean;
  hasMissingOrStalePath: boolean;
}): boolean {
  if (!params.isAlive) return true;
  if (params.isLegacySea) return true;
  if (params.hasMissingOrStalePath) return true;
  if (!params.runningVersion) return false;
  const cmp = compareImcodesVersions(params.runningVersion, params.bundledVersion);
  return cmp !== null && cmp < 0;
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
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
  const p = pathOpsFor(platform);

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
  const metaOwnership = classifyMetaExplicitPaths(meta, imcodesHome, resourcesPath);
  if (metaOwnership === 'non_bundled') {
    return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'runtime_meta_non_bundled' };
  }

  const isAlive = meta.pid !== null ? isPidAlive(meta.pid) : false;
  const runningVersion = isAlive ? meta.version : null;

  if (platform === 'darwin') {
    const plistPath = options.plistPath ?? resolveDefaultLaunchAgentPlistPath(homeDir);
    const hasPlist = checkExists(plistPath);
    if (!hasPlist) {
      if (metaOwnership !== 'bundled' && metaOwnership !== 'legacy_sea') {
        return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'no_launch_agent' };
      }
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'launch_agent_missing' };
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

    const progKind = classifyDaemonLaunchTarget(programArguments[0]!, imcodesHome, resourcesPath);
    const secondArg = programArguments[1];
    const entryKind = progKind !== 'legacy_sea' && secondArg && /[\\/]/u.test(secondArg)
      ? classifyDaemonLaunchTarget(secondArg, imcodesHome, resourcesPath)
      : 'unknown';

    if (progKind === 'non_bundled' || entryKind === 'non_bundled') {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'plist_non_bundled' };
    }
    const isLegacySea = progKind === 'legacy_sea' || metaOwnership === 'legacy_sea';
    const isBundled = progKind === 'bundled' || entryKind === 'bundled' || metaOwnership === 'bundled';
    if (!isLegacySea && !isBundled) {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'plist_unclassified' };
    }

    const missingTarget = !checkExists(programArguments[0]!)
      || (Boolean(programArguments[1] && programArguments[1].includes('/')) && !checkExists(programArguments[1]!));
    const versionCmp = runningVersion ? compareImcodesVersions(runningVersion, bundled.version) : null;
    const isNewerOrEqual = isAlive && versionCmp !== null && versionCmp >= 0;
    const pointsOutsideCurrentBundle = !isTargetInsideCurrentBundle(programArguments[0]!, bundled.runtimeRoot)
      || (Boolean(programArguments[1]) && !isTargetInsideCurrentBundle(programArguments[1]!, bundled.runtimeRoot));

    if (isNewerOrEqual && !isLegacySea && !missingTarget) {
      return { action: 'up_to_date', bundledVersion: bundled.version, runningVersion };
    }

    const shouldRestart = needsRestartDecision({
      isAlive,
      runningVersion,
      bundledVersion: bundled.version,
      isLegacySea,
      hasMissingOrStalePath: missingTarget,
    });
    if (!shouldRestart) {
      return { action: 'up_to_date', bundledVersion: bundled.version, runningVersion };
    }

    const label = parseLaunchAgentLabel(xml);
    const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
    const serviceTarget = `gui/${uid}/${label}`;
    const shouldRewritePlist = isLegacySea || missingTarget || (versionCmp !== null && versionCmp < 0 && pointsOutsideCurrentBundle);

    if (shouldRewritePlist) {
      const plannedArgs = [bundled.nodePath, bundled.bootstrapPath ?? bundled.entryPath, 'start', '--foreground'];
      const replaced = replacePlistProgramArguments(xml, plannedArgs);
      if (!replaced) {
        return { action: 'error', bundledVersion: bundled.version, runningVersion, detail: 'plist_replace_failed' };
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
      write(tmpPath, nextXml, 'utf8', existingMode);
      rename(tmpPath, plistPath);

      await exec('launchctl', ['bootout', serviceTarget], { timeoutMs });
      const bootRes = await exec('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { timeoutMs });
      if (bootRes.status !== 0) {
        await exec('launchctl', ['unload', plistPath], { timeoutMs });
        await exec('launchctl', ['load', plistPath], { timeoutMs });
      }
      options.onStateChanged?.();
      return { action: 'refreshed_and_restarted', bundledVersion: bundled.version, runningVersion };
    }

    const kickRes = await exec('launchctl', ['kickstart', '-k', serviceTarget], { timeoutMs });
    if (kickRes.status !== 0) {
      await exec('launchctl', ['bootout', serviceTarget], { timeoutMs });
      const bootRes = await exec('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { timeoutMs });
      if (bootRes.status !== 0) {
        await exec('launchctl', ['unload', plistPath], { timeoutMs });
        await exec('launchctl', ['load', plistPath], { timeoutMs });
      }
    }
    options.onStateChanged?.();
    return { action: 'restarted', bundledVersion: bundled.version, runningVersion };
  }

  // Windows (win32)
  const watchdogPath = p.join(imcodesHome, 'daemon-watchdog.cmd');
  const vbsPath = p.join(imcodesHome, 'daemon-launcher.vbs');
  const hasWatchdog = checkExists(watchdogPath);
  let watchdogTargets: string[] = [];
  if (hasWatchdog) {
    try {
      watchdogTargets = extractWindowsWatchdogLaunchTargets(readText(watchdogPath, 'utf8'));
    } catch {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'watchdog_unreadable' };
    }
  }

  let watchdogOwnership: OwnershipKind = 'unknown';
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
  if (watchdogHasLegacySea) watchdogOwnership = 'legacy_sea';
  else if (watchdogHasBundled) watchdogOwnership = 'bundled';

  if (watchdogOwnership === 'unknown' && metaOwnership === 'unknown') {
    return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'win_unclassified' };
  }

  const isLegacySea = watchdogOwnership === 'legacy_sea' || metaOwnership === 'legacy_sea';
  const missingTarget = !hasWatchdog || watchdogTargets.some((t) => /^[A-Za-z]:\\/u.test(t) && !checkExists(t));
  const versionCmp = runningVersion ? compareImcodesVersions(runningVersion, bundled.version) : null;
  const isNewerOrEqual = isAlive && versionCmp !== null && versionCmp >= 0;
  const pointsOutsideCurrentBundle = watchdogTargets.length === 0
    || watchdogTargets.some((t) => !isTargetInsideCurrentBundle(t, bundled.runtimeRoot));

  if (isNewerOrEqual && !isLegacySea && !missingTarget) {
    return { action: 'up_to_date', bundledVersion: bundled.version, runningVersion };
  }

  const shouldRestart = needsRestartDecision({
    isAlive,
    runningVersion,
    bundledVersion: bundled.version,
    isLegacySea,
    hasMissingOrStalePath: missingTarget,
  });
  if (!shouldRestart) {
    return { action: 'up_to_date', bundledVersion: bundled.version, runningVersion };
  }

  const shouldRewriteWatchdog = !hasWatchdog
    || isLegacySea
    || missingTarget
    || (versionCmp !== null && versionCmp < 0 && pointsOutsideCurrentBundle);

  if (shouldRewriteWatchdog) {
    ensureDir(imcodesHome, { recursive: true });
    write(watchdogPath, renderBundledWatchdogCmd(bundled), 'utf8');
    if (!checkExists(vbsPath) || isLegacySea || missingTarget) {
      write(vbsPath, encodeBundledVbsUtf16(watchdogPath));
    }
  }

  // Stop ONLY verified bundled daemon processes under the bundle/fallback runtime roots (never unrelated node.exe or reused PIDs).
  const safeEnv: NodeJS.ProcessEnv = {
    ...env,
    IMCODES_SYNC_RT_PREFIX: `${p.join(resourcesPath, 'daemon-runtime')}\\`,
    IMCODES_SYNC_SEA_EXE: p.join(resourcesPath, 'imcodes.exe'),
    IMCODES_SYNC_HOME_RT_PREFIX: `${p.join(imcodesHome, 'daemon-runtime')}\\`,
  };
  await exec(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      [
        '$rt = $env:IMCODES_SYNC_RT_PREFIX;',
        '$sea = $env:IMCODES_SYNC_SEA_EXE;',
        '$homeRt = $env:IMCODES_SYNC_HOME_RT_PREFIX;',
        'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {',
        '  $ep = $_.ExecutablePath;',
        '  if ($ep -and ($ep.StartsWith($rt, [StringComparison]::OrdinalIgnoreCase) -or $ep.Equals($sea, [StringComparison]::OrdinalIgnoreCase) -or $ep.StartsWith($homeRt, [StringComparison]::OrdinalIgnoreCase))) {',
        '    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue',
        '  }',
        '}',
      ].join(' '),
    ],
    { timeoutMs, env: safeEnv },
  );

  // Start the updated bundled daemon via Scheduled Task, falling back to detached launcher/direct node.
  const runTaskRes = await exec('schtasks', ['/Run', '/TN', WINDOWS_TASK_NAME], { timeoutMs, env });
  if (runTaskRes.status !== 0) {
    if (checkExists(vbsPath)) {
      spawnDetached('wscript.exe', [vbsPath], { env });
    } else {
      spawnDetached(bundled.nodePath, [bundled.entryPath, 'start', '--foreground'], { env });
    }
  }

  options.onStateChanged?.();
  return {
    action: shouldRewriteWatchdog ? 'refreshed_and_restarted' : 'restarted',
    bundledVersion: bundled.version,
    runningVersion,
  };
}

/**
 * Asynchronously reconcile a bound PC App-managed bundled daemon on startup.
 * Single-flight per `imcodesHome`, fail-safe (never throws), and strictly
 * refuses to touch global `npm i -g imcodes` daemons, dev checkouts, newer
 * R2-upgraded runtimes, or active in-flight upgrades.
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
