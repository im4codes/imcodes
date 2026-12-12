import { execSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  WINDOWS_DAEMON_LOCK_PIPE,
  resolveImcodesHome,
  resolveWindowsDefaultHome,
  windowsDaemonLockPipeName,
} from './windows-daemon-lock.js';
import {
  parseDaemonProcessListing,
  parseWatchdogProcessListing,
  watchdogCommandLineMatchesHome as sharedWatchdogCommandLineMatchesHome,
  windowsTaskName,
  inspectWindowsDaemonTask,
  hasManagedWindowsStartup,
} from './windows-daemon-watchdog.mjs';
import {
  isRecordedProcessIdentityCurrent,
  readInstanceLockMetadata,
} from '../daemon/instance-lock.js';

const WINDOWS_COMMAND_TIMEOUT_MS = 15_000;

function readDaemonPid(currentPid?: number): number | null {
  const pidFile = resolve(resolveImcodesHome(), 'daemon.pid');
  try {
    const pid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    if (!pid || pid <= 0 || pid === currentPid) return null;
    // A stale custom-home pid can be reused by another isolated daemon.  Do
    // not taskkill by number alone: bind it to this HOME's lock metadata and
    // verify the recorded process start identity before returning it.
    if (isHomeScopedInstance()) {
      const metadata = readInstanceLockMetadata();
      if (!metadata || metadata.pid !== pid
        || metadata.socketPath !== windowsDaemonLockPipeName()
        || !isRecordedProcessIdentityCurrent(metadata)) return null;
    }
    return pid;
  } catch {
    return null;
  }
}

function isHomeScopedInstance(): boolean {
  return windowsDaemonLockPipeName() !== WINDOWS_DAEMON_LOCK_PIPE;
}

function daemonTaskName(): string {
  return windowsTaskName('daemon', resolveImcodesHome(), defaultStateHome());
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM on Windows means the process IS alive but was spawned in a
    // different security context (e.g. via VBS/watchdog detached launch).
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Tree-kill every cmd.exe process whose command line references
 *  daemon-watchdog.  Works on any Windows locale and any Windows version
 *  (Windows 10/11, Server 2016/2019/2022/2025) — newer Windows Server
 *  images have deprecated `wmic`, so we use PowerShell's CIM cmdlets.
 *
 *  Why this exists:
 *    - Old daemon installs (pre-fix) wrote watchdog.cmd with a UTF-8 BOM.
 *    - cmd.exe parses [BOM]@echo as the unknown command "[BOM]@echo" and
 *      crash-loops forever printing the same error.
 *    - Restart/upgrade must KILL these zombies before laying down new
 *      files; otherwise the old watchdog re-spawns on the next loop tick
 *      and overwrites the daemon PID with a stale one.
 *
 *  This function is best-effort: it logs nothing and swallows all errors. */
export function killAllStaleWatchdogs(): void {
  if (process.platform !== 'win32') return;
  // Match the exact canonical artifact for both default and scoped homes.
  const pids = findStaleWatchdogPids(resolveImcodesHome());
  for (const pid of pids) {
    try {
      // `/T` has hung indefinitely on real Task Scheduler VBS -> CMD -> Node
      // trees. Kill the wrapper only; restartWindowsDaemon separately removes
      // daemon processes after the wrapper can no longer respawn them.
      execSync(`taskkill /f /pid ${pid}`, {
        stdio: 'ignore', windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      });
    } catch { /* already dead or bounded timeout */ }
  }
}

/** Enumerate cmd.exe processes whose command line references daemon-watchdog.
 *  Tries PowerShell via a temp .ps1 file (works on every Windows since 7),
 *  then falls back to wmic for legacy Windows where PowerShell is missing.
 *
 *  CRITICAL: PowerShell command must be in a .ps1 FILE, not passed via
 *  `-Command "..."`.  When the script contains nested double quotes
 *  (e.g. inside a Filter clause), cmd.exe→powershell command-line parsing
 *  closes the outer quote prematurely and the script becomes truncated.
 *  This was the root cause of the CI failure. */
export function watchdogCommandLineMatchesHome(commandLine: string, stateHome: string): boolean {
  return sharedWatchdogCommandLineMatchesHome(commandLine, stateHome, defaultStateHome());
}

function findStaleWatchdogPids(stateHome?: string): number[] {
  const pids = new Set<number>();
  const currentHome = stateHome ?? resolveImcodesHome();
  const defaultHome = defaultStateHome();
  // ── PowerShell path (works on every Windows since 7) ────────────────────
  let scriptDir: string | null = null;
  try {
    scriptDir = mkdtempSync(join(tmpdir(), 'imcodes-watchdog-query-'));
    const scriptPath = join(scriptDir, 'find-stale.ps1');
    // Use single quotes around 'cmd.exe' inside the filter to avoid escaping
    // headaches.  Format-Wide -Property ProcessId so each PID is on its own
    // line for easy parsing.
    writeFileSync(
      scriptPath,
      "Get-CimInstance Win32_Process -Filter \"Name='cmd.exe'\" | " +
      "Where-Object { $_.CommandLine -like '*daemon-watchdog*' } | " +
        "ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }\r\n",
    );
    const out = execSync(
      `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"`,
      {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      },
    );
    for (const pid of parseWatchdogProcessListing(out, currentHome, defaultHome)) pids.add(pid);
  } catch { /* fall through to wmic */ } finally {
    if (scriptDir) {
      try { rmSync(scriptDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  if (pids.size > 0) return [...pids];
  // ── Legacy wmic path ────────────────────────────────────────────────────
  // A verified metadata PID is authoritative; avoid an expensive process
  // scan in that common scoped-restart path.  The command-line fallback is
  // only needed when metadata is absent/stale (or for default legacy recovery).
  try {
    const out = execSync(
      `wmic process where "Name='cmd.exe' and CommandLine like '%daemon-watchdog%'" get ProcessId,CommandLine /format:list`,
      {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      },
    );
    for (const pid of parseWatchdogProcessListing(out, currentHome, defaultHome)) pids.add(pid);
  } catch { /* both methods failed */ }
  return [...pids];
}

function defaultStateHome(): string {
  return resolveWindowsDefaultHome();
}

// ── Launcher methods (all hidden — no visible windows) ──────────────────────

function tryStartVbsLauncher(): boolean {
  const vbs = resolve(resolveImcodesHome(), 'daemon-launcher.vbs');
  if (!existsSync(vbs)) return false;
  spawn('wscript', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  return true;
}

function tryStartScheduledTask(): boolean {
  try {
    execSync(`schtasks /Run /TN ${daemonTaskName()}`, {
      stdio: 'ignore', windowsHide: true,
      timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
    });
    return true;
  } catch {
    return false;
  }
}

function tryStartStartupShortcut(): boolean {
  if (isHomeScopedInstance()) return false;
  const startupCmd = resolve(
    homedir(),
    'AppData',
    'Roaming',
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    'imcodes-daemon.cmd',
  );
  if (!existsSync(startupCmd)) return false;
  const cmdExe = process.env.COMSPEC || `${process.env.SystemRoot || 'C:\\Windows'}\\system32\\cmd.exe`;
  spawn(cmdExe, ['/c', startupCmd], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  return true;
}

/** Remove the upgrade.lock if it exists.  Returns true if a lock was removed.
 *
 *  When the user explicitly invokes `imcodes restart`, OR after we tree-kill
 *  the entire watchdog tree, any in-progress upgrade is by definition
 *  already broken — we just killed its daemon and watchdog.  Leaving the
 *  lock would only block the freshly spawned watchdog from launching the
 *  new daemon (it would enter `:wait_lock` and spin forever).
 *
 *  Real-world incident on 2026-05-07: an auto-upgrade triggered from an
 *  OLD daemon (pre-paren-fix) generated an upgrade.cmd with an unescaped
 *  `(` inside an `if exist ()` block.  cmd.exe's paren-counting derailed
 *  partway through the script, so the success path's `del UPGRADE_LOCK`
 *  never ran.  The user then ran `imcodes restart` to recover, which timed
 *  out at 15 s waiting for a new daemon PID — because the new watchdog was
 *  parked on the stale lock from the wedged auto-upgrade.
 *
 *  Try `del` first; if the file is held open by a transient AV scan or a
 *  weird ACL, fall back to PowerShell `Remove-Item -Force`. */
function clearUpgradeLock(): boolean {
  if (process.platform !== 'win32') return false;
  const lockPath = resolve(resolveImcodesHome(), 'upgrade.lock');
  if (!existsSync(lockPath)) return false;
  try {
    rmSync(lockPath, { force: true });
    if (!existsSync(lockPath)) return true;
  } catch { /* fall through to PS */ }
  try {
    execSync(
      `powershell -NoProfile -NonInteractive -Command "Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath '${lockPath}'"`,
      {
        stdio: 'ignore', windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      },
    );
  } catch { /* ignore */ }
  return !existsSync(lockPath);
}

/** Restart the Windows daemon by killing the entire watchdog tree and
 *  spawning a fresh hidden watchdog.
 *
 *  Previous approach only killed the daemon node process, leaving the old
 *  watchdog cmd.exe alive.  The old watchdog would respawn the daemon with
 *  potentially stale code, AND the new launcher would spawn a second watchdog,
 *  leading to duplicate loops and version-mismatch restarts.
 *
 *  Now we:
 *  1. Kill the entire watchdog tree (wscript→cmd→node) so nothing stale remains.
 *  2. Clear any stale upgrade.lock — the old daemon and watchdogs are dead, so
 *     any in-progress upgrade is already broken; leaving the lock would park
 *     the new watchdog in :wait_lock indefinitely.
 *  3. Launch a fresh hidden watchdog via VBS (preferred) / schtask / shortcut.
 *  4. Wait for a new daemon PID. */
export function restartWindowsDaemon(currentPid?: number, launchMode?: 'scheduled' | 'startup'): boolean {
  if (launchMode === 'scheduled') {
    const { status } = inspectWindowsDaemonTask(daemonTaskName(), resolve(resolveImcodesHome(), 'daemon-launcher.vbs'));
    if (status !== 'healthy' && status !== 'legacy' && status !== 'custom') return false;
  } else if (launchMode === 'startup') {
    if (!hasManagedWindowsStartup(resolveImcodesHome(), defaultStateHome(), daemonTaskName())) return false;
    if (inspectWindowsDaemonTask(daemonTaskName(), resolve(resolveImcodesHome(), 'daemon-launcher.vbs')).status !== 'missing') return false;
  }
  const previousPid = readDaemonPid(currentPid);
  if (previousPid && isPidAlive(previousPid)) {
    // Kill the daemon process. The watchdog loop will detect the exit and
    // restart it automatically (within ~5 seconds).
    try {
      execSync(`taskkill /f /pid ${previousPid}`, {
        stdio: 'ignore', windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      });
    } catch { /* not running or bounded timeout */ }
  }
  // CRITICAL: also tree-kill any stale daemon-watchdog cmd.exe processes by
  // command-line pattern.  This handles the upgrade-from-bad-watchdog case
  // where an OLD watchdog with a UTF-8 BOM is in a crash-loop printing
  // "is not a recognized command" forever.  Without this kill, the new
  // watchdog we spawn below will race with the old one.
  killAllStaleWatchdogs();
  // Killing only the wrapper avoids taskkill's `/T` deadlock. Remove any
  // daemon child that survived as an orphan before starting the owned task.
  killOrphanDaemonProcesses();
  // After killing all watchdogs and the daemon, any auto-upgrade that was
  // mid-flight is already broken — clear its lock so the new watchdog
  // doesn't park on it.  See clearUpgradeLock() doc for the full incident.
  clearUpgradeLock();

  // If no watchdog is running (e.g. first start after bind), launch one.
  // Priority: scheduled task (owns and supervises the watchdog) > direct VBS
  // compatibility fallback > legacy Startup shortcut.
  // If a watchdog IS already running, it will restart the daemon on its own —
  // but launching a second VBS is harmless (the daemon lock prevents duplicates,
  // and the extra watchdog exits when it sees "already running").
  let triggered = false;
  if (launchMode === 'scheduled') {
    triggered = tryStartScheduledTask();
  } else if (launchMode === 'startup') {
    triggered = tryStartVbsLauncher();
  } else if (tryStartScheduledTask()) {
    triggered = true;
  } else if (tryStartVbsLauncher()) {
    triggered = true;
  } else if (tryStartStartupShortcut()) {
    triggered = true;
  }
  if (!triggered) return false;

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const pid = readDaemonPid(currentPid);
    if (pid && pid !== previousPid && isPidAlive(pid)) return true;
    if (!previousPid && pid && isPidAlive(pid)) return true;
    sleepMs(250);
  }
  return false;
}

/** PowerShell `-like` pattern for daemon node.exe command lines. `-like` treats
 *  backslash literally (only `` ` `` escapes), so this must contain SINGLE
 *  backslashes: a doubled `\\` pattern never matches a real Windows path. */
export const DAEMON_PROCESS_LIKE_PATTERN = '*node_modules\\imcodes\\dist*';

/** Forcefully kill any node.exe process that is listening on the imcodes
 *  daemon's home-scoped named pipe (the default is
 *  `windowsDaemonLockPipeName()`).  This handles the
 *  edge case where an orphan daemon survives `taskkill` because it was
 *  spawned with elevated privileges.  We use `wmic process delete` (the
 *  one method that works against permission-denied targets in our test
 *  environment) and PowerShell `Stop-Process -Force` as fallback.
 *
 *  This is the LAST RESORT before bind/restart give up.  Without it, a
 *  user with an orphan daemon from a crashed previous session can never
 *  restart imcodes successfully.
 *
 *  Returns true if at least one orphan was killed. */
export function killOrphanDaemonProcesses(): boolean {
  if (process.platform !== 'win32') return false;
  const currentHome = resolveImcodesHome();
  const defaultHome = defaultStateHome();
  const lockPipeName = windowsDaemonLockPipeName();
  const candidatePids = new Set<number>();

  // Lock metadata is the authoritative identity for the current instance and
  // works even when an older launcher does not expose IMCODES_HOME in its
  // command line.  Verify both the pipe and process-start token before using
  // the PID; never taskkill a reused PID.
  const metadata = readInstanceLockMetadata();
  if (metadata && metadata.socketPath === lockPipeName
    && isRecordedProcessIdentityCurrent(metadata)
    && metadata.pid !== process.pid) {
    candidatePids.add(metadata.pid);
  }

  // Also inspect command lines so recovery can find an orphan whose metadata
  // file was lost.  The shared home matcher is deliberately strict: a daemon
  // is killable only when its command line names this canonical state home.
  // There is no default-home no-path exception for daemons (only watchdogs
  // have that legacy compatibility escape hatch).
  let scriptDir: string | null = null;
  if (candidatePids.size === 0) try {
    scriptDir = mkdtempSync(join(tmpdir(), 'imcodes-orphan-query-'));
    const scriptPath = join(scriptDir, 'find-orphans.ps1');
    writeFileSync(
      scriptPath,
      `# instance-lock-pipe: ${lockPipeName}\r\n` +
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
        `Where-Object { $_.CommandLine -like '${DAEMON_PROCESS_LIKE_PATTERN}' } | ` +
        "ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }\r\n",
    );
    const out = execSync(
      `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${scriptPath}"`,
      {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      },
    );
    for (const pid of parseDaemonProcessListing(out, currentHome, defaultHome)) {
      if (pid !== process.pid) candidatePids.add(pid);
    }
  } catch { /* enumeration failed; metadata path remains available */ } finally {
    if (scriptDir) {
      try { rmSync(scriptDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  let killed = false;
  for (const pid of candidatePids) {
    try {
      execSync(`taskkill /f /pid ${pid}`, {
        stdio: 'ignore', windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      });
      if (!isPidAlive(pid)) { killed = true; continue; }
    } catch { /* try next method */ }
    try {
      execSync(`wmic process where ProcessId=${pid} delete`, {
        stdio: 'ignore', windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      });
      if (!isPidAlive(pid)) { killed = true; continue; }
    } catch { /* try PowerShell fallback */ }
    try {
      execSync(
        `powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue"`,
        {
          stdio: 'ignore', windowsHide: true,
          timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
        },
      );
      if (!isPidAlive(pid)) killed = true;
    } catch { /* gave up */ }
  }
  return killed;
}

/** Ensure the imcodes daemon is running on Windows.
 *
 *  This is the SINGLE entry point that bind / restart / repair-watchdog /
 *  upgrade should all call.  It handles every edge case we've hit:
 *
 *  1. Stale daemon.pid file pointing at a dead process
 *  2. Crash-looping watchdog from the BOM bug (killed via command-line match)
 *  3. Orphan daemon holding the named-pipe lock (killed via wmic delete)
 *  4. Missing watchdog files (caller should regenerate before calling this)
 *  5. Multiple watchdogs racing (de-duped: kill all → spawn one)
 *
 *  Returns true if a daemon is alive at the end.  */
export function ensureDaemonRunning(currentPid?: number, launchMode?: 'scheduled' | 'startup'): boolean {
  if (process.platform !== 'win32') return false;
  // restartWindowsDaemon owns the complete ordered cleanup. Do not pre-run
  // the same expensive CIM/taskkill probes here: the previous duplication
  // made repair-watchdog take minutes and amplified any Windows command hang.
  return restartWindowsDaemon(currentPid, launchMode);
}
