import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseLaunchAgentPlistPaths,
  resolveDefaultLaunchAgentPlistPath,
  resolveImcodesHomeDir,
} from './bind.js';
import { compareImcodesVersions } from './shared-imcodes-version.js';
import { replacePlistProgramArguments } from './shared-macos-daemon-launch.js';
import {
  classifyDaemonLaunchTarget,
  classifyLiveProcess,
  decideBundledDaemonAction,
  encodeBundledVbsUtf16,
  ensurePlistPathEnv,
  extractWindowsWatchdogLaunchTargets,
  isLaunchctlNotLoaded,
  isTargetInsideCurrentBundle,
  parseLaunchAgentHomeEnv,
  parseLaunchAgentLabel,
  parseLaunchctlPrint,
  pathOpsFor,
  readDaemonRuntimeMeta,
  readLauncherTargetVersion,
  releaseOwnedLockDir,
  renderBundledWatchdogCmd,
  resolveBundledRuntime,
  restoreBinaryFile,
  sameNormalizedDir,
  tryAcquireLockDir,
  type BundledDaemonExecResult,
  type BundledDaemonProcessInfo,
  type DaemonRuntimeMeta,
} from './bundled-daemon-sync-helpers.js';

export { classifyDaemonLaunchTarget };
export type { BundledDaemonExecResult, BundledDaemonProcessInfo };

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
  confirmTimeoutMs?: number;
  confirmPollMs?: number;
  existsSync?: (filePath: string) => boolean;
  readFileSync?: (filePath: string, encoding: 'utf8') => string;
  readFileBuffer?: (filePath: string) => Buffer;
  writeFileSync?: (filePath: string, data: string | Buffer, encoding?: 'utf8', mode?: number) => void;
  mkdirSync?: (dirPath: string, options?: { recursive?: boolean }) => void;
  rmdirSync?: (dirPath: string) => void;
  rmSync?: (targetPath: string, options?: { recursive?: boolean; force?: boolean }) => void;
  renameSync?: (oldPath: string, newPath: string) => void;
  statSync?: (filePath: string) => { mode: number };
  isPidAlive?: (pid: number) => boolean;
  inspectProcess?: (pid: number) => Promise<BundledDaemonProcessInfo | null> | BundledDaemonProcessInfo | null;
  confirmStarted?: (ctx: { platform: 'darwin' | 'win32'; expectedVersion: string }) => Promise<boolean> | boolean;
  sleep?: (ms: number) => Promise<void>;
  exec?: BundledDaemonExecFn;
  spawnDetached?: BundledDaemonSpawnDetachedFn;
  onStateChanged?: () => void;
}

interface WindowsTaskOwnership {
  status: 'missing' | 'owned' | 'foreign' | 'disabled' | 'unavailable';
}

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_WAIT_MS = 3_000;
const DEFAULT_CONFIRM_TIMEOUT_MS = 5_000;
const DEFAULT_CONFIRM_POLL_MS = 150;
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

async function defaultConfirmDaemonStarted(params: {
  platform: 'darwin' | 'win32';
  expectedVersion: string;
  previousMeta: DaemonRuntimeMeta;
  wasAliveBefore: boolean;
  imcodesHome: string;
  resourcesPath: string;
  serviceTarget?: string;
  timeoutMs: number;
  confirmTimeoutMs: number;
  confirmPollMs: number;
  checkExists: (filePath: string) => boolean;
  readText: (filePath: string, encoding: 'utf8') => string;
  isPidAlive: (pid: number) => boolean;
  inspectProcess: (pid: number) => Promise<BundledDaemonProcessInfo | null> | BundledDaemonProcessInfo | null;
  exec: BundledDaemonExecFn;
  sleep: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, params.confirmTimeoutMs);
  for (;;) {
    const nextMeta = readDaemonRuntimeMeta(params.imcodesHome, params.platform, params.checkExists, params.readText);
    const metaVersionCmp = nextMeta.version ? compareImcodesVersions(nextMeta.version, params.expectedVersion) : null;
    const versionOk = metaVersionCmp !== null && metaVersionCmp >= 0;
    const instanceAdvanced = !params.wasAliveBefore
      || (nextMeta.pid !== null && nextMeta.pid !== params.previousMeta.pid)
      || (nextMeta.startToken !== null && nextMeta.startToken !== params.previousMeta.startToken)
      || (nextMeta.startedAt !== null && params.previousMeta.startedAt !== null && nextMeta.startedAt > params.previousMeta.startedAt)
      || (
        params.previousMeta.version !== null
        && compareImcodesVersions(params.previousMeta.version, params.expectedVersion) !== null
        && compareImcodesVersions(params.previousMeta.version, params.expectedVersion)! < 0
        && versionOk
      );

    if (!nextMeta.pidConflict && nextMeta.pid !== null && versionOk && instanceAdvanced && params.isPidAlive(nextMeta.pid)) {
      const proc = await params.inspectProcess(nextMeta.pid);
      if (proc && classifyLiveProcess(proc, params.imcodesHome, params.resourcesPath) === 'owned') {
        return true;
      }
    }

    if (params.platform === 'darwin' && params.serviceTarget) {
      const printRes = await params.exec('launchctl', ['print', params.serviceTarget], { timeoutMs: params.timeoutMs });
      if (printRes.status === 0 && printRes.stdout.trim()) {
        const loaded = parseLaunchctlPrint(printRes.stdout);
        if (loaded.pid && params.isPidAlive(loaded.pid) && (!nextMeta.version || versionOk)) {
          const proc = await params.inspectProcess(loaded.pid);
          if (proc && classifyLiveProcess(proc, params.imcodesHome, params.resourcesPath) === 'owned' && (instanceAdvanced || loaded.pid !== params.previousMeta.pid)) {
            return true;
          }
        }
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await params.sleep(Math.min(params.confirmPollMs, remaining));
  }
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
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { [PSCustomObject]@{ ExecutablePath = $p.ExecutablePath; CommandLine = $p.CommandLine; CreationDate = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { '' } } | ConvertTo-Json -Compress }`,
      ],
      { timeoutMs },
    );
    if (res.status !== 0 || !res.stdout.trim()) return null;
    try {
      const parsed = JSON.parse(res.stdout.trim()) as {
        ExecutablePath?: unknown;
        CommandLine?: unknown;
        CreationDate?: unknown;
      };
      const commandLine = typeof parsed.CommandLine === 'string' ? parsed.CommandLine.trim() : '';
      const executablePath = typeof parsed.ExecutablePath === 'string' ? parsed.ExecutablePath.trim() : undefined;
      const creationDate = typeof parsed.CreationDate === 'string' && parsed.CreationDate.trim()
        ? parsed.CreationDate.trim()
        : undefined;
      if (!commandLine && !executablePath) return null;
      return { commandLine, executablePath, creationDate };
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
  const confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  const confirmPollMs = options.confirmPollMs ?? DEFAULT_CONFIRM_POLL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const checkExists = options.existsSync ?? existsSync;
  const readText = options.readFileSync ?? ((f: string, enc: 'utf8') => readFileSync(f, enc));
  const readBytes = options.readFileBuffer ?? ((f: string) => {
    try {
      return readFileSync(f);
    } catch {
      const text = readText(f, 'utf8');
      return Buffer.from(text, 'utf8');
    }
  });
  const write = options.writeFileSync ?? ((f: string, data: string | Buffer, enc?: 'utf8', mode?: number) => {
    if (typeof data === 'string') {
      writeFileSync(f, data, { encoding: enc ?? 'utf8', ...(mode !== undefined ? { mode } : {}) });
    } else {
      writeFileSync(f, data, mode !== undefined ? { mode } : undefined);
    }
  });
  const ensureDir = options.mkdirSync ?? ((d: string, opts?: { recursive?: boolean }) => {
    mkdirSync(d, opts);
  });
  const removeEmptyDir = options.rmdirSync ?? ((d: string) => {
    rmdirSync(d);
  });
  const remove = options.rmSync ?? ((target: string, opts?: { recursive?: boolean; force?: boolean }) => {
    rmSync(target, opts);
  });
  const rename = options.renameSync ?? renameSync;
  const getStat = options.statSync ?? ((f: string) => ({ mode: statSync(f).mode }));
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const exec = options.exec ?? defaultExec;
  const inspectProcess = options.inspectProcess
    ?? ((pid: number) => defaultInspectProcess(pid, platform, exec, timeoutMs));
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
  const p = pathOpsFor(platform);
  const defaultImcodesHome = p.join(homeDir, '.imcodes');
  const lockDirPath = p.join(imcodesHome, UPGRADE_LOCK_DIR_NAME);
  const fileLockPath = p.join(imcodesHome, WINDOWS_UPGRADE_LOCK_NAME);

  if (!checkExists(p.join(imcodesHome, 'server.json'))) {
    return { action: 'skipped_unbound' };
  }

  const bundled = resolveBundledRuntime(resourcesPath, platform, checkExists, readText);
  if (!bundled || !resourcesPath) {
    return { action: 'skipped_no_bundled_runtime' };
  }

  if (checkExists(lockDirPath) || checkExists(fileLockPath)) {
    return { action: 'skipped_upgrade_in_progress', bundledVersion: bundled.version };
  }

  const meta = readDaemonRuntimeMeta(imcodesHome, platform, checkExists, readText);
  if (meta.pidConflict) {
    return {
      action: 'skipped_non_bundled',
      bundledVersion: bundled.version,
      detail: 'daemon_pid_metadata_conflict',
    };
  }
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
    const previousPlistBytes = Buffer.from(xml, 'utf8');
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

    // Verify loaded launchd service; timeout/indeterminate MUST fail closed (never bootout/kickstart).
    const printRes = await exec('launchctl', ['print', serviceTarget], { timeoutMs });
    if (printRes.status === 0) {
      if (printRes.stdout.trim()) {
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
    } else if (!isLaunchctlNotLoaded(printRes)) {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'launchctl_print_indeterminate' };
    }

    // Verify live PID identity (reject global foreign daemon & distinguish recycled unrelated PID).
    let isAlive = false;
    let liveProcessVerified = false;
    if (rawPidAlive && meta.pid !== null) {
      const proc = await inspectProcess(meta.pid);
      if (!proc) {
        return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'process_inspect_indeterminate' };
      }
      const cls = classifyLiveProcess(proc, imcodesHome, resourcesPath);
      if (cls === 'foreign') {
        return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'live_process_foreign' };
      }
      if (cls === 'owned') {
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

    // Re-check both locks AND atomically acquire daemon-runtime-upgrade.lock.d right before mutating!
    if (checkExists(lockDirPath) || checkExists(fileLockPath)) {
      return { action: 'skipped_upgrade_in_progress', bundledVersion: bundled.version };
    }
    const lockToken = randomUUID();
    const acquireRes = tryAcquireLockDir({
      lockDirPath,
      token: lockToken,
      mkdir: ensureDir,
      rmdir: removeEmptyDir,
      write,
      joinFn: p.join,
    });
    if (acquireRes === 'busy') {
      return { action: 'skipped_upgrade_in_progress', bundledVersion: bundled.version };
    }
    if (acquireRes === 'owner_write_failed') {
      return {
        action: 'error',
        bundledVersion: bundled.version,
        runningVersion: decision.effectiveVersion,
        detail: 'upgrade_lock_owner_write_failed',
      };
    }

    try {
      // Close TOCTOU window between fileLockPath check and lockDirPath creation.
      if (checkExists(fileLockPath)) {
        return { action: 'skipped_upgrade_in_progress', bundledVersion: bundled.version };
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
        const confirmed = loadedOk && await (
          options.confirmStarted
            ? options.confirmStarted({ platform: 'darwin', expectedVersion: bundled.version })
            : defaultConfirmDaemonStarted({
                platform: 'darwin',
                expectedVersion: bundled.version,
                previousMeta: meta,
                wasAliveBefore: isAlive,
                imcodesHome,
                resourcesPath,
                serviceTarget,
                timeoutMs,
                confirmTimeoutMs,
                confirmPollMs,
                checkExists,
                readText,
                isPidAlive,
                inspectProcess,
                exec,
                sleep,
              })
        );
        if (!confirmed) {
          restoreBinaryFile({
            targetPath: plistPath,
            previousBytes: previousPlistBytes,
            existedBefore: true,
            mode: existingMode,
            write,
            rename,
            rm: remove,
          });
          return {
            action: 'error',
            bundledVersion: bundled.version,
            runningVersion: decision.effectiveVersion,
            detail: loadedOk ? 'launchctl_start_not_confirmed' : 'launchctl_reload_failed',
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
      const confirmed = restartedOk && await (
        options.confirmStarted
          ? options.confirmStarted({ platform: 'darwin', expectedVersion: bundled.version })
          : defaultConfirmDaemonStarted({
              platform: 'darwin',
              expectedVersion: bundled.version,
              previousMeta: meta,
              wasAliveBefore: isAlive,
              imcodesHome,
              resourcesPath,
              serviceTarget,
              timeoutMs,
              confirmTimeoutMs,
              confirmPollMs,
              checkExists,
              readText,
              isPidAlive,
              inspectProcess,
              exec,
              sleep,
            })
      );
      if (!confirmed) {
        return {
          action: 'error',
          bundledVersion: bundled.version,
          runningVersion: decision.effectiveVersion,
          detail: restartedOk ? 'launchctl_start_not_confirmed' : 'launchctl_restart_failed',
        };
      }
      options.onStateChanged?.();
      return {
        action: 'restarted',
        bundledVersion: bundled.version,
        runningVersion: decision.effectiveVersion,
      };
    } finally {
      releaseOwnedLockDir({ lockDirPath, token: lockToken, exists: checkExists, readText, rm: remove, joinFn: p.join });
    }
  }

  // Windows (win32)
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

  let previousWatchdogBuf: Buffer;
  let previousWatchdog: string;
  try {
    previousWatchdogBuf = readBytes(watchdogPath);
    previousWatchdog = previousWatchdogBuf.toString('utf8');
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
  if (taskOwnership.status === 'foreign' || taskOwnership.status === 'disabled' || taskOwnership.status === 'unavailable') {
    return {
      action: 'skipped_non_bundled',
      bundledVersion: bundled.version,
      detail: `windows_task_${taskOwnership.status}`,
    };
  }

  // Verify live PID identity (reject global foreign daemon & distinguish recycled unrelated PID).
  let isAlive = false;
  let liveProcessVerified = false;
  let verifiedDaemonPid: number | null = null;
  let verifiedDaemonCreated = '';
  if (rawPidAlive && meta.pid !== null) {
    const proc = await inspectProcess(meta.pid);
    if (!proc) {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'process_inspect_indeterminate' };
    }
    const cls = classifyLiveProcess(proc, imcodesHome, resourcesPath);
    if (cls === 'foreign') {
      return { action: 'skipped_non_bundled', bundledVersion: bundled.version, detail: 'live_process_foreign' };
    }
    if (cls === 'owned') {
      isAlive = true;
      liveProcessVerified = true;
      verifiedDaemonPid = meta.pid;
      verifiedDaemonCreated = proc.creationDate ?? '';
    }
  }

  const isLegacySea = watchdogHasLegacySea;
  const vbsExistedBefore = checkExists(vbsPath);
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

  const isProtectedNewer = decision.detail === 'running_newer_than_bundled'
    || decision.detail === 'launcher_newer_than_bundled';
  if (decision.shouldSkipAsUpToDate && (isProtectedNewer || vbsExistedBefore || taskOwnership.status !== 'owned')) {
    return {
      action: 'up_to_date',
      bundledVersion: bundled.version,
      runningVersion: decision.effectiveVersion,
      ...(decision.detail ? { detail: decision.detail } : {}),
    };
  }

  // Re-check both locks AND atomically acquire daemon-runtime-upgrade.lock.d right before mutating!
  if (checkExists(lockDirPath) || checkExists(fileLockPath)) {
    return { action: 'skipped_upgrade_in_progress', bundledVersion: bundled.version };
  }
  const lockToken = randomUUID();
  const winAcquireRes = tryAcquireLockDir({
    lockDirPath,
    token: lockToken,
    mkdir: ensureDir,
    rmdir: removeEmptyDir,
    write,
    joinFn: p.join,
  });
  if (winAcquireRes === 'busy') {
    return { action: 'skipped_upgrade_in_progress', bundledVersion: bundled.version };
  }
  if (winAcquireRes === 'owner_write_failed') {
    return {
      action: 'error',
      bundledVersion: bundled.version,
      runningVersion: decision.effectiveVersion,
      detail: 'upgrade_lock_owner_write_failed',
    };
  }

  try {
    if (checkExists(fileLockPath)) {
      return { action: 'skipped_upgrade_in_progress', bundledVersion: bundled.version };
    }

    const needVbsRewrite = !vbsExistedBefore || (decision.shouldRewriteLauncher && (isLegacySea || missingTarget));
    let previousVbsBytes: Buffer | null = null;
    if (needVbsRewrite && vbsExistedBefore) {
      try {
        previousVbsBytes = readBytes(vbsPath);
      } catch {
        return { action: 'error', bundledVersion: bundled.version, runningVersion: decision.effectiveVersion, detail: 'vbs_read_failed' };
      }
    }

    // Stop ONLY the verified instance PID (bound to its CreationDate so PID reuse cannot hit another process),
    // plus cmd.exe processes whose parsed /c or /k target path equals exact watchdogPath (never `.bak` or substring).
    if (verifiedDaemonPid !== null || decision.shouldRewriteLauncher) {
      const stopEnv: NodeJS.ProcessEnv = {
        ...env,
        IMCODES_SYNC_TARGET_PID: verifiedDaemonPid !== null ? String(verifiedDaemonPid) : '0',
        IMCODES_SYNC_TARGET_CREATED: verifiedDaemonCreated,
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
            '$targetPid = 0; [void][int]::TryParse($env:IMCODES_SYNC_TARGET_PID, [ref]$targetPid);',
            '$targetCreated = $env:IMCODES_SYNC_TARGET_CREATED;',
            '$wd = $env:IMCODES_SYNC_WATCHDOG_PATH;',
            '$wdFull = if ($wd) { try { [IO.Path]::GetFullPath($wd) } catch { "" } } else { "" };',
            '$waitMs = 3000; [void][int]::TryParse($env:IMCODES_SYNC_WAIT_MS, [ref]$waitMs);',
            'function Test-ExactWatchdogCmd($cl) {',
            '  if (-not $wdFull -or -not $cl) { return $false }',
            '  $m = [regex]::Match($cl, "(?i)(?:^|\\s)/[ck]\\s+(?:\\"([^\\"]+)\\"|([^\\s\\"]+))");',
            '  if (-not $m.Success) { return $false }',
            '  $scriptArg = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value };',
            '  try { return [IO.Path]::GetFullPath($scriptArg).Equals($wdFull, [StringComparison]::OrdinalIgnoreCase) } catch { return $false }',
            '}',
            'function Get-MatchedDaemonProcs {',
            '  $list = @();',
            '  if ($wdFull) {',
            '    Get-CimInstance Win32_Process -Filter "Name=\'cmd.exe\'" -ErrorAction SilentlyContinue | ForEach-Object {',
            '      if (Test-ExactWatchdogCmd $_.CommandLine) {',
            '        $cd = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString("o") } else { "" };',
            '        $list += [PSCustomObject]@{ Id = [int]$_.ProcessId; Created = $cd }',
            '      }',
            '    }',
            '  }',
            '  if ($targetPid -gt 0) {',
            '    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$targetPid" -ErrorAction SilentlyContinue;',
            '    if ($proc) {',
            '      $cd = if ($proc.CreationDate) { $proc.CreationDate.ToUniversalTime().ToString("o") } else { "" };',
            '      if (-not $targetCreated -or $cd -eq $targetCreated) {',
            '        $list += [PSCustomObject]@{ Id = [int]$proc.ProcessId; Created = $cd }',
            '      }',
            '    }',
            '  }',
            '  return $list',
            '}',
            '$initial = @(Get-MatchedDaemonProcs);',
            'foreach ($item in $initial) {',
            '  $cur = Get-CimInstance Win32_Process -Filter "ProcessId=$($item.Id)" -ErrorAction SilentlyContinue;',
            '  if (-not $cur) { continue }',
            '  $curCd = if ($cur.CreationDate) { $cur.CreationDate.ToUniversalTime().ToString("o") } else { "" };',
            '  if (-not $item.Created -or $curCd -eq $item.Created) {',
            '    Stop-Process -Id $item.Id -Force -ErrorAction SilentlyContinue',
            '  }',
            '}',
            '$deadline = (Get-Date).AddMilliseconds($waitMs);',
            '$remaining = @(Get-MatchedDaemonProcs);',
            'while ($remaining.Count -gt 0 -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 150; $remaining = @(Get-MatchedDaemonProcs) }',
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
    }

    let wroteWatchdog = false;
    let wroteVbs = false;
    const rollbackWindowsFiles = (): void => {
      if (wroteWatchdog) {
        restoreBinaryFile({
          targetPath: watchdogPath,
          previousBytes: previousWatchdogBuf,
          existedBefore: true,
          write,
          rename,
          rm: remove,
        });
      }
      if (wroteVbs) {
        restoreBinaryFile({
          targetPath: vbsPath,
          previousBytes: previousVbsBytes,
          existedBefore: vbsExistedBefore,
          write,
          rename,
          rm: remove,
        });
      }
    };

    try {
      ensureDir(imcodesHome, { recursive: true });
      if (decision.shouldRewriteLauncher) {
        const wdTmp = `${watchdogPath}.tmp-${process.pid}-${Date.now()}`;
        write(wdTmp, renderBundledWatchdogCmd(bundled), 'utf8');
        rename(wdTmp, watchdogPath);
        wroteWatchdog = true;
      }
      if (needVbsRewrite) {
        const vbsTmp = `${vbsPath}.tmp-${process.pid}-${Date.now()}`;
        write(vbsTmp, encodeBundledVbsUtf16(watchdogPath));
        rename(vbsTmp, vbsPath);
        wroteVbs = true;
      }
    } catch (err) {
      rollbackWindowsFiles();
      return {
        action: 'error',
        bundledVersion: bundled.version,
        runningVersion: decision.effectiveVersion,
        detail: err instanceof Error ? err.message : 'launcher_write_failed',
      };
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
    const confirmed = started && await (
      options.confirmStarted
        ? options.confirmStarted({ platform: 'win32', expectedVersion: bundled.version })
        : defaultConfirmDaemonStarted({
            platform: 'win32',
            expectedVersion: bundled.version,
            previousMeta: meta,
            wasAliveBefore: isAlive,
            imcodesHome,
            resourcesPath,
            timeoutMs,
            confirmTimeoutMs,
            confirmPollMs,
            checkExists,
            readText,
            isPidAlive,
            inspectProcess,
            exec,
            sleep,
          })
    );
    if (!confirmed) {
      rollbackWindowsFiles();
      return {
        action: 'error',
        bundledVersion: bundled.version,
        runningVersion: decision.effectiveVersion,
        detail: started ? 'windows_start_not_confirmed' : 'windows_start_failed',
      };
    }

    options.onStateChanged?.();
    return {
      action: (decision.shouldRewriteLauncher || needVbsRewrite) ? 'refreshed_and_restarted' : 'restarted',
      bundledVersion: bundled.version,
      runningVersion: decision.effectiveVersion,
    };
  } finally {
    releaseOwnedLockDir({ lockDirPath, token: lockToken, exists: checkExists, readText, rm: remove, joinFn: p.join });
  }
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
