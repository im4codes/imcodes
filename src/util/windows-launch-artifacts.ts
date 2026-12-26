import { writeFile, mkdir, stat, truncate } from 'fs/promises';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { execFileSync, execSync } from 'child_process';
import path, { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { tmpdir } from 'os';
import {
  resolveImcodesHome,
  resolveWindowsDefaultHome,
} from './windows-daemon-lock.js';
import {
  parseWatchdogProcessListing, windowsTaskName, normalizeWindowsTaskHome,
  inspectWindowsDaemonTask, repairWindowsLegacyDaemonTask, hasManagedWindowsLauncher,
  hasManagedWindowsStartup, type WindowsDaemonTaskStatus,
} from './windows-daemon-watchdog.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const TASK_WATCHDOG_INTERVAL = 'PT1M';
const WINDOWS_COMMAND_TIMEOUT_MS = 15_000;

/** Sentinel file that tells the watchdog loop to pause.
 *  Created by the upgrade batch before npm install, deleted after restart. */
export const UPGRADE_LOCK_FILE = join(resolveImcodesHome(), 'upgrade.lock');

export interface LaunchPaths {
  nodeExe: string;
  imcodesScript: string;
  watchdogPath: string;
  vbsPath: string;
  logPath: string;
}

export function windowsDaemonTaskName(paths: LaunchPaths): string {
  const stateHome = path.win32.dirname(paths.watchdogPath);
  const defaultHome = resolveWindowsDefaultHome();
  return windowsTaskName('daemon', stateHome, defaultHome);
}

/**
 * Refuse to write machine-wide Windows launch artifacts from an isolated
 * instance.  A child may override USERPROFILE, but that must never make its
 * scoped state look like the default account home or let it overwrite the
 * `imcodes-daemon` task and default watchdog files.
 */
export function assertWindowsLaunchIdentity(paths: LaunchPaths): void {
  const stateHome = path.win32.dirname(paths.watchdogPath);
  const currentHome = resolveImcodesHome();
  const defaultHome = resolveWindowsDefaultHome();
  const currentIsScoped = normalizeWindowsTaskHome(currentHome) !== normalizeWindowsTaskHome(defaultHome);
  const writesDefaultPath = normalizeWindowsTaskHome(stateHome) === normalizeWindowsTaskHome(defaultHome);
  const taskName = windowsTaskName('daemon', stateHome, defaultHome);
  if (currentIsScoped && (writesDefaultPath || taskName === 'imcodes-daemon')) {
    throw new Error('windows_scoped_instance_refuses_default_daemon_artifacts');
  }
}

function scopedEnvironmentPrefix(paths: LaunchPaths): string {
  // Synthetic test paths are left on the legacy env-var form. Production
  // artifacts for a non-default home bake the state/home values into the
  // launcher so Task Scheduler cannot relaunch the default instance.
  const stateHome = path.win32.dirname(paths.watchdogPath);
  const currentHome = resolveImcodesHome();
  const defaultHome = resolveWindowsDefaultHome();
  if (normalizeWindowsTaskHome(stateHome) !== normalizeWindowsTaskHome(currentHome)
    || normalizeWindowsTaskHome(currentHome) === normalizeWindowsTaskHome(defaultHome)) return '';
  const userHome = path.win32.dirname(stateHome);
  const quote = (value: string) => value.replaceAll('^', '^^').replaceAll('&', '^&').replaceAll('|', '^|');
  // Keep USERPROFILE inherited from the real Windows account.  On Windows
  // Node's homedir() uses USERPROFILE; overriding it here would make a
  // scoped daemon mistake its isolated home for the legacy default and
  // register/launch the machine-wide task name.  IMCODES_HOME is the state
  // identity, while HOME is the scoped shell-home override.
  return `set "IMCODES_HOME=${quote(stateHome)}"\r\nset "HOME=${quote(userHome)}"\r\nset "IMCODES_DEFAULT_HOME=${quote(path.win32.dirname(defaultHome))}"\r\n`;
}

/** Home lines for the watchdog .cmd: the scoped prefix, or the default install's %USERPROFILE%-based home. */
function homeEnvironmentLines(paths: LaunchPaths): string[] {
  const scoped = scopedEnvironmentPrefix(paths).trimEnd().split('\r\n').filter(Boolean);
  return scoped.length > 0 ? scoped : ['set "IMCODES_HOME=%USERPROFILE%\\.imcodes"'];
}

function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function windowsTaskStartBoundary(now: Date): string {
  const start = new Date(now.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`
    + `T${pad(start.getHours())}:${pad(start.getMinutes())}:00`;
}

/** Resolve the account that owns the interactive daemon session. */
export function resolveWindowsDaemonTaskUserId(
  env: NodeJS.ProcessEnv = process.env,
  currentIdentity: () => string = () => execFileSync('whoami', [], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: WINDOWS_COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  }).trim(),
): string {
  try {
    const identity = currentIdentity().trim();
    if (identity) return identity;
  } catch { /* use environment fallback */ }
  const username = env.USERNAME?.trim() || env.USER?.trim();
  if (!username) throw new Error('windows_daemon_task_user_unavailable');
  const envDomain = env.USERDOMAIN?.trim();
  // OpenSSH sessions on standalone Windows hosts commonly report
  // USERDOMAIN=WORKGROUP. That is not a valid account authority and makes
  // schtasks reject the XML. Prefer COMPUTERNAME for local accounts.
  const domain = envDomain && envDomain.toUpperCase() !== 'WORKGROUP'
    ? envDomain
    : env.COMPUTERNAME?.trim() || envDomain;
  return domain ? `${domain}\\${username}` : username;
}

/**
 * Durable Task Scheduler definition for the per-user Windows daemon.
 *
 * Boot + logon cover normal startup. The one-minute trigger is intentional:
 * Task Scheduler's RestartOnFailure does not fire when an externally killed
 * child causes a wrapper to exit successfully. IgnoreNew makes each tick a
 * no-op while the long-running watchdog is healthy, and starts a replacement
 * within one minute when the complete task tree disappears.
 */
export function windowsDaemonScheduledTaskXml(
  paths: LaunchPaths,
  userId: string = resolveWindowsDaemonTaskUserId(),
  now: Date = new Date(),
): string {
  const escapedUserId = escapeXmlText(userId);
  const startBoundary = windowsTaskStartBoundary(now);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>IM.codes daemon watchdog</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger><Enabled>true</Enabled></BootTrigger>
    <LogonTrigger><Enabled>true</Enabled><UserId>${escapedUserId}</UserId></LogonTrigger>
    <TimeTrigger>
      <StartBoundary>${startBoundary}</StartBoundary>
      <Enabled>true</Enabled>
      <Repetition><Interval>${TASK_WATCHDOG_INTERVAL}</Interval></Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${escapedUserId}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure><Interval>${TASK_WATCHDOG_INTERVAL}</Interval><Count>255</Count></RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>wscript.exe</Command>
      <Arguments>&quot;${escapeXmlText(paths.vbsPath)}&quot;</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

export function encodeWindowsDaemonScheduledTaskXml(xml: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
}

/** Replace legacy ONLOGON registrations with the durable task definition. */
export function installWindowsScheduledTask(paths: LaunchPaths, replaceExisting = true): boolean {
  assertWindowsLaunchIdentity(paths);
  let taskDir: string | null = null;
  try {
    taskDir = mkdtempSync(join(tmpdir(), 'imcodes-daemon-task-'));
    const taskXmlPath = join(taskDir, 'imcodes-daemon.xml');
    const xml = windowsDaemonScheduledTaskXml(paths);
    writeFileSync(taskXmlPath, encodeWindowsDaemonScheduledTaskXml(xml), { mode: 0o600 });
    execFileSync('schtasks', ['/Create', '/TN', windowsDaemonTaskName(paths), '/XML', taskXmlPath, ...(replaceExisting ? ['/F'] : [])], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: WINDOWS_COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    return true;
  } catch {
    return false;
  } finally {
    if (taskDir) {
      try { rmSync(taskDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

/** Resolve all paths needed for the Windows daemon launch chain. */
export function resolveLaunchPaths(): LaunchPaths {
  const baseDir = resolveImcodesHome();
  return {
    nodeExe: process.execPath,
    imcodesScript: join(__dirname, '..', 'index.js'),
    watchdogPath: join(baseDir, 'daemon-watchdog.cmd'),
    vbsPath: join(baseDir, 'daemon-launcher.vbs'),
    logPath: join(baseDir, 'watchdog.log'),
  };
}

/** Write the daemon-watchdog.cmd that loops and restarts the daemon.
 *
 *  IMPORTANT: this file is parsed by cmd.exe.  Two non-obvious rules:
 *
 *  1. cmd.exe does NOT understand a UTF-8 BOM at the start of a .cmd file.
 *     The BOM bytes (EF BB BF) are treated as part of the first command,
 *     so `[BOM]@echo off` becomes the unknown command "[BOM]@echo".
 *     => never write a BOM here.
 *
 *  2. For paths that ALWAYS live under the user's profile (the lock file,
 *     watchdog log) we use environment-variable expansion
 *     (%USERPROFILE%, %APPDATA%) which cmd.exe resolves at runtime using
 *     the OS's native wide-character API — no encoding round-trip.
 *
 *  3. For the npm-installed shim path we cannot blindly assume
 *     `%APPDATA%\npm\imcodes.cmd` — that's only correct when the user's
 *     npm global prefix happens to match the default.  With nvm / fnm /
 *     volta / a custom `npm config set prefix`, npm writes to a totally
 *     different location, and hardcoding `%APPDATA%\npm` makes the
 *     watchdog launch an OLD stale shim left over from a previous default-
 *     prefix install (or do nothing).  Symptom in the wild: user runs
 *     `imcodes` upgrade, npm install succeeds against the real prefix,
 *     daemon "restart" launches the stale `%APPDATA%\npm\imcodes.cmd`
 *     and the version stays pinned at whatever was last default-prefix-
 *     installed.  See commit log around 4/29/2026.
 *
 *     Resolution: derive the real prefix from THIS module's own install
 *     path (`paths.imcodesScript`) — that's exactly where npm just put us
 *     — and only use the `%APPDATA%\npm\` form when it provably matches.
 *     Falls back to direct node+script for dev installs where there's no
 *     shim at all. */
export function renderWatchdogCmd(paths: LaunchPaths): string {
  // The watchdog .cmd is a Windows-only artifact and the input path uses
  // backslashes. Use `path.win32.*` explicitly so the resolution behaves
  // identically when this code is unit-tested on POSIX dev machines —
  // otherwise POSIX `path.dirname` doesn't recognise backslashes and
  // collapses the whole string to ".", silently breaking the npm-prefix
  // detection below.
  const npmGlobalBin = path.win32.dirname(paths.imcodesScript).replace(/[/\\]node_modules[/\\]imcodes[/\\]dist[/\\]src$/i, '');
  const shimPath = path.win32.join(npmGlobalBin, 'imcodes.cmd');
  const useShim = existsSync(shimPath);

  // Pick how to spell the shim path inside the watchdog .cmd:
  //   - If the resolved shim is the default `%APPDATA%\npm\imcodes.cmd`
  //     we keep the env-var form so non-ASCII usernames don't get
  //     mangled by any UTF-8 ↔ ANSI round-trip in the .cmd file.
  //   - Otherwise (custom prefix, nvm, fnm, volta, system nodejs install)
  //     we MUST emit the absolute path — otherwise the watchdog launches
  //     a stale shim at the default location and the user's npm-installed
  //     upgrade is silently bypassed.
  const appdataNpm = process.env.APPDATA ? path.win32.join(process.env.APPDATA, 'npm') : null;
  const isDefaultPrefix = appdataNpm
    ? npmGlobalBin.toLowerCase() === appdataNpm.toLowerCase()
    : false;
  const shimLaunchTarget = isDefaultPrefix
    ? '%APPDATA%\\npm\\imcodes.cmd'
    : shimPath;

  // Build the launch line.  Either form gets prefixed with `call ` so cmd.exe
  // returns to the loop after the daemon exits (without `call`, control would
  // hand off to the .cmd shim and never come back).
  const launchCmd = useShim
    ? `call "${shimLaunchTarget}" start --foreground`
    : `call "${paths.nodeExe}" "${paths.imcodesScript}" start --foreground`;

  // Preflight script — Windows-side equivalent of `bin/imcodes-launch.sh`.
  // Detects half-installed `node_modules` (commander/ws/hono/etc. as
  // empty placeholder dirs from a killed `npm install -g imcodes@…`)
  // and same-pinned-version-reinstalls BEFORE each daemon-launch
  // attempt. Without this, the watchdog only catches PROCESS death and
  // a stuck upgrade.lock — a half-finished install crashes the daemon
  // at first import, watchdog restarts it, same crash, infinite loop.
  //
  // Routed through the npm-generated .cmd shim
  // (`<prefix>\imcodes-launch-preflight.cmd`) for the same reason the
  // launch line uses `imcodes.cmd`: avoid embedding absolute paths
  // (which contain the username) into the .cmd body, since cmd.exe's
  // UTF-8 ↔ ANSI roundtrip mangles non-ASCII characters. Env-var form
  // works because the shim resolves the actual node + script paths
  // internally via Win32 wide-char APIs.
  //
  // Three regimes:
  //   a) default prefix (%APPDATA%\npm) AND shim present → env-var
  //      form, no path embedding.
  //   b) custom prefix (nvm/fnm/volta) AND shim present → absolute
  //      shim path. Username may leak but those installs typically
  //      don't have non-ASCII paths anyway.
  //   c) shim absent (older imcodes versions that pre-date the
  //      preflight) → emit no preflight line, fall through to launch
  //      directly (graceful degradation; the next upgrade lands the
  //      shim and self-heal kicks in from then on).
  const preflightShimPath = path.win32.join(npmGlobalBin, 'imcodes-launch-preflight.cmd');
  const preflightShimExists = existsSync(preflightShimPath);
  const preflightShimTarget = isDefaultPrefix
    ? '%APPDATA%\\npm\\imcodes-launch-preflight.cmd'
    : preflightShimPath;
  const preflightLine = preflightShimExists
    ? `call "${preflightShimTarget}" >> "%IMCODES_HOME%\\watchdog.log" 2>&1`
    : null;

  // CRITICAL: use `ping`-based sleep instead of `timeout /t N /nobreak`.
  // `timeout` requires a real console for stdin (it polls keypresses to
  // detect interrupt).  When this watchdog is launched via wscript →
  // WshShell.Run, the spawned cmd has NO console, so `timeout` aborts
  // immediately with "Input redirection is not supported, exiting the
  // process immediately." — meaning the watchdog spins at full CPU and
  // logs thousands of "Upgrade in progress, waiting..." lines per minute.
  // `ping -n N+1 127.0.0.1 >nul` waits ~N seconds with no console need.
  //
  // We also separate the lock-wait state from the post-daemon retry:
  // logging ONCE on entry/exit instead of every poll, and polling at 30 s
  // intervals during lock-wait (vs 5 s after a clean daemon exit).
  //
  // SELF-HEALING for stuck locks: every wait_loop iteration runs a tiny
  // PowerShell stale-lock probe.  If the upgrade.lock file is older than
  // 10 minutes (= longer than any realistic npm install completion path),
  // we assume the upgrade script crashed before reaching its `:done`
  // safety-net and remove the lock ourselves.  This is the difference
  // between "auto-upgrade silently wedges the daemon for hours until the
  // user notices" and "auto-upgrade self-recovers within ~10 minutes
  // even if the upgrade.cmd was malformed".  The exit-the-wait-state log
  // line distinguishes the stale-lock recovery from a normal lock release.
  return [
    '@echo off',
    'chcp 65001 >nul 2>&1',
    // Every path below goes through %IMCODES_HOME%. A scoped home bakes it in;
    // the default install must still define it (via %USERPROFILE% so cmd.exe
    // expands non-ASCII profile names natively), or it would expand to empty
    // and the lock/log would land at the drive root.
    ...homeEnvironmentLines(paths),
    ':loop',
    'if exist "%IMCODES_HOME%\\upgrade.lock" goto wait_lock',
    // Preflight FIRST (when the shim is installed): detects half-
    // installed node_modules / missing dist/ from a killed
    // `npm install -g imcodes@…` and reinstalls the pinned version
    // BEFORE we let cmd.exe try to launch a daemon that would crash
    // at first import. Older installs that pre-date the preflight
    // shim simply skip this line — graceful degradation.
    ...(preflightLine ? [preflightLine] : []),
    `${launchCmd} >> "%IMCODES_HOME%\\watchdog.log" 2>&1`,
    'ping -n 6 127.0.0.1 >nul 2>&1',
    'goto loop',
    ':wait_lock',
    'echo [%date% %time%] Upgrade in progress, waiting for lock to clear... >> "%IMCODES_HOME%\\watchdog.log"',
    ':wait_loop',
    'ping -n 31 127.0.0.1 >nul 2>&1',
    'if not exist "%IMCODES_HOME%\\upgrade.lock" goto lock_cleared',
    // Stale-lock probe: if the lock file mtime is >10 minutes old, the
    // upgrade script crashed before its `:done` cleanup ran — remove the
    // lock ourselves so the daemon can come back up.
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

export async function writeWatchdogCmd(paths: LaunchPaths): Promise<void> {
  await mkdir(dirname(paths.watchdogPath), { recursive: true });
  // CRITICAL: write as plain UTF-8 with NO BOM. cmd.exe does not understand
  // BOMs in batch files — the BOM bytes get prepended to the first command
  // and cmd reports "[BOM]@echo is not a recognized command".
  await writeFile(paths.watchdogPath, renderWatchdogCmd(paths), 'utf8');
}

/** @deprecated cmd.exe does not understand UTF-8 BOMs in batch files; the BOM
 *  bytes break the very first command of the script.  Kept here only so
 *  upgrade scripts that already imported it continue to compile — they should
 *  switch to plain `writeFile(..., 'utf8')` instead. */
export function encodeCmdAsUtf8Bom(content: string): Buffer {
  return Buffer.from(content, 'utf8');
}

/** Write the daemon-launcher.vbs that starts the watchdog CMD hidden.
 *
 *  IMPORTANT: VBS files MUST be saved as UTF-16 LE with BOM on Windows.
 *  wscript reads BOM-less files as ANSI (the system codepage, e.g. GBK on
 *  Chinese Windows), so a UTF-8 file with non-ASCII characters in the
 *  watchdog path (e.g. a username with Chinese characters) gets garbled
 *  and wscript can't find the .cmd file.
 *
 *  WaitOnReturn MUST be true. Task Scheduler launches this VBS and needs the
 *  wrapper to remain alive for the lifetime of daemon-watchdog.cmd; otherwise
 *  the task reports success immediately and cannot supervise the watchdog.
 *
 *  `On Error Resume Next` ensures wscript NEVER pops up an error dialog. */
export async function writeVbsLauncher(paths: LaunchPaths): Promise<void> {
  await mkdir(dirname(paths.vbsPath), { recursive: true });
  const stateHome = path.win32.dirname(paths.watchdogPath);
  const currentHome = resolveImcodesHome();
  const defaultHome = resolveWindowsDefaultHome();
  const scoped = normalizeWindowsTaskHome(stateHome) === normalizeWindowsTaskHome(currentHome)
    && normalizeWindowsTaskHome(currentHome) !== normalizeWindowsTaskHome(defaultHome);
  const vbsQuote = (value: string) => value.replaceAll('"', '""');
  const env = scoped
    ? `WshShell.Environment("Process")("IMCODES_HOME") = "${vbsQuote(stateHome)}"\r\n`
      + `WshShell.Environment("Process")("HOME") = "${vbsQuote(path.win32.dirname(stateHome))}"\r\n`
      + `WshShell.Environment("Process")("IMCODES_DEFAULT_HOME") = "${vbsQuote(path.win32.dirname(defaultHome))}"\r\n`
    : '';
  const vbs = `On Error Resume Next\r\nSet WshShell = CreateObject("WScript.Shell")\r\n${env}WshShell.Run """${paths.watchdogPath}""", 0, True\r\n`;
  await writeFile(paths.vbsPath, encodeVbsAsUtf16(vbs));
}

/** Encode a VBS source string as UTF-16 LE with BOM (the only encoding
 *  Windows wscript reliably parses for non-ASCII paths). */
export function encodeVbsAsUtf16(content: string): Buffer {
  return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(content, 'utf16le')]);
}

/** Truncate the watchdog log if it exceeds 1 MB. */
export async function rotateWatchdogLog(paths: LaunchPaths): Promise<void> {
  try {
    const st = await stat(paths.logPath);
    if (st.size > 1_048_576) {
      await truncate(paths.logPath, 0);
    }
  } catch {
    // Log file doesn't exist yet — nothing to rotate.
  }
}

/** Regenerate all Windows daemon launch artifacts with current paths.
 *
 *  Tree-kills any existing daemon-watchdog cmd.exe processes BEFORE writing
 *  the new files.  This is critical when the user is recovering from a
 *  crash-loop caused by an OLD watchdog file with a UTF-8 BOM (cmd.exe
 *  parses [BOM]@echo as the unknown command "[BOM]@echo" forever).
 *  Without the kill, the old watchdog still has the bad file mapped and
 *  will overwrite our PID file with stale data.
 *
 *  Process matching is by command-line pattern via wmic, which is
 *  language-independent — works on en-US, zh-CN, ja-JP and any other Windows
 *  locale. */
export interface WindowsWatchdogRepairResult {
  registration: WindowsDaemonTaskStatus | 'created' | 'repaired' | 'startup' | 'repair_failed';
  launchMode: 'scheduled' | 'startup' | null;
}

export interface WindowsStartupKeepaliveDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Test seam only: bypass VITEST/NODE_ENV=test guard with injected deps. */
  allowInTest?: boolean;
  resolvePaths?: () => LaunchPaths;
  assertIdentity?: (paths: LaunchPaths) => void;
  taskName?: (paths: LaunchPaths) => string;
  defaultHome?: () => string;
  inspectTask?: typeof inspectWindowsDaemonTask;
  hasManagedStartup?: typeof hasManagedWindowsStartup;
  hasManagedLauncher?: typeof hasManagedWindowsLauncher;
  installTask?: (paths: LaunchPaths, replaceExisting: boolean) => boolean;
  repairLegacyTask?: typeof repairWindowsLegacyDaemonTask;
}

export interface WindowsStartupKeepaliveResult {
  action: 'skipped' | 'unchanged' | 'created' | 'repaired' | 'repair_failed';
  status?: WindowsDaemonTaskStatus;
  reason?: 'non-windows' | 'test-env' | 'startup' | 'no-managed-launcher';
}

/**
 * Non-disruptive Windows daemon startup keepalive backfill.
 *
 * Only upgrades `legacy` scheduled tasks or recreates `missing` tasks when a
 * managed launcher exists. Never calls `killAllStaleWatchdogsBeforeRegen()`
 * (which would kill the live watchdog during startup) and never overrides
 * `disabled`, `manual`, `foreign`, or `unavailable` task states.
 */
export function ensureWindowsDaemonKeepaliveOnStartup(
  deps: WindowsStartupKeepaliveDeps = {},
): WindowsStartupKeepaliveResult {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return { action: 'skipped', reason: 'non-windows' };
  const env = deps.env ?? process.env;
  if (!deps.allowInTest && (Boolean(env.VITEST) || env.NODE_ENV === 'test')) {
    return { action: 'skipped', reason: 'test-env' };
  }
  const paths = (deps.resolvePaths ?? resolveLaunchPaths)();
  (deps.assertIdentity ?? assertWindowsLaunchIdentity)(paths);
  const name = (deps.taskName ?? windowsDaemonTaskName)(paths);
  const home = path.win32.dirname(paths.watchdogPath);
  const inspection = (deps.inspectTask ?? inspectWindowsDaemonTask)(name, paths.vbsPath);
  switch (inspection.status) {
    case 'disabled':
    case 'manual':
    case 'foreign':
    case 'custom':
    case 'unavailable':
      return { action: 'skipped', status: inspection.status };
    case 'healthy':
      return { action: 'unchanged', status: inspection.status };
    case 'legacy':
      return (deps.repairLegacyTask ?? repairWindowsLegacyDaemonTask)(name, inspection)
        ? { action: 'repaired', status: inspection.status }
        : { action: 'repair_failed', status: inspection.status };
    case 'missing':
      if ((deps.hasManagedStartup ?? hasManagedWindowsStartup)(home, (deps.defaultHome ?? resolveWindowsDefaultHome)(), name)) {
        return { action: 'skipped', status: inspection.status, reason: 'startup' };
      }
      if ((deps.hasManagedLauncher ?? hasManagedWindowsLauncher)(home)) {
        return (deps.installTask ?? installWindowsScheduledTask)(paths, false)
          ? { action: 'created', status: inspection.status }
          : { action: 'repair_failed', status: inspection.status };
      }
      return { action: 'skipped', status: inspection.status, reason: 'no-managed-launcher' };
  }
}

export async function regenerateAllArtifacts(): Promise<WindowsWatchdogRepairResult> {
  const paths = resolveLaunchPaths();
  assertWindowsLaunchIdentity(paths);
  const name = windowsDaemonTaskName(paths);
  const home = path.win32.dirname(paths.watchdogPath);
  const inspection = inspectWindowsDaemonTask(name, paths.vbsPath);
  let registration: WindowsWatchdogRepairResult['registration'] = inspection.status;
  let launchMode: WindowsWatchdogRepairResult['launchMode'] = 'scheduled';
  switch (inspection.status) {
    case 'disabled':
    case 'manual':
    case 'foreign':
    case 'unavailable':
      return { registration, launchMode: null };
    case 'missing':
      if (hasManagedWindowsStartup(home, resolveWindowsDefaultHome(), name)) {
        registration = 'startup';
        launchMode = 'startup';
      } else if (hasManagedWindowsLauncher(home)) {
        // The earlier query is not a lock: never force-overwrite a task
        // registered by somebody else between inspection and creation.
        if (!installWindowsScheduledTask(paths, false)) return { registration: 'repair_failed', launchMode: null };
        registration = 'created';
      } else {
        return { registration: 'manual', launchMode: null };
      }
      break;
    case 'legacy':
      if (!repairWindowsLegacyDaemonTask(name, inspection)) return { registration: 'repair_failed', launchMode: null };
      registration = 'repaired';
      break;
  }
  killAllStaleWatchdogsBeforeRegen();
  await writeWatchdogCmd(paths);
  await writeVbsLauncher(paths);
  await rotateWatchdogLog(paths);
  return { registration, launchMode };
}

function killAllStaleWatchdogsBeforeRegen(): void {
  if (process.platform !== 'win32') return;
  // Bind cleanup to the exact resolved state-home artifact for both default
  // and scoped homes. The default pipe remains backward-compatible, but a
  // default restart must not kill another isolated instance's watchdog.
  const currentHome = resolveImcodesHome();
  const defaultHome = resolveWindowsDefaultHome();
  // PowerShell first (works on every Windows including ones where wmic is gone)
  // CRITICAL: use a temp .ps1 file, NOT `-Command "..."` — nested double
  // quotes inside the script body get truncated by cmd.exe→powershell
  // command-line parsing.  See windows-daemon.ts findStaleWatchdogPids.
  let pids: number[] = [];
  let scriptDir: string | null = null;
  try {
    scriptDir = mkdtempSync(join(tmpdir(), 'imcodes-watchdog-regen-'));
    const scriptPath = join(scriptDir, 'find-stale.ps1');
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
    pids.push(...parseWatchdogProcessListing(out, currentHome, defaultHome));
  } catch { /* fall through */ } finally {
    if (scriptDir) {
      try { rmSync(scriptDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  if (pids.length === 0) {
    try {
      const out = execSync(
        `wmic process where "Name='cmd.exe' and CommandLine like '%daemon-watchdog%'" get ProcessId,CommandLine /format:list`,
        {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
          timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
        },
      );
      pids = parseWatchdogProcessListing(out, currentHome, defaultHome);
    } catch { /* both methods failed */ }
  }
  for (const pid of pids) {
    try {
      // Do not use `/T` here. On real VBS -> CMD -> Node task trees Windows
      // can block taskkill indefinitely while traversing the console/job
      // descendants. The caller separately terminates daemon processes.
      execSync(`taskkill /f /pid ${pid}`, {
        stdio: 'ignore', windowsHide: true,
        timeout: WINDOWS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL',
      });
    } catch { /* already dead or bounded timeout */ }
  }
}
