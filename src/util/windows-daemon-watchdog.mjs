import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const TASK_BASE_NAMES = Object.freeze({
  daemon: 'imcodes-daemon',
  watchdog: 'imcodes-daemon-watchdog',
  's4u-guard': 'imcodes-daemon-s4u-guard',
});

/** Canonical identity used by every Windows per-home registration. */
export function normalizeWindowsTaskHome(home) {
  return win32.resolve(String(home).replaceAll('/', '\\')).replace(/[\\]+$/, '').toLowerCase();
}

export function windowsHomeHash(home) {
  return createHash('sha256').update(normalizeWindowsTaskHome(home), 'utf8').digest('hex').slice(0, 12);
}

/**
 * Return the Task Scheduler name for a role/home pair.  The real user's
 * default installation keeps the historical names; isolated homes receive
 * the same stable short hash used by the lock pipe.
 */
export function windowsTaskName(role, stateHome, defaultHome = stateHome) {
  const base = TASK_BASE_NAMES[role];
  if (!base) throw new Error(`unknown_windows_task_role:${role}`);
  if (normalizeWindowsTaskHome(stateHome) === normalizeWindowsTaskHome(defaultHome)) return base;
  return `${base}-${windowsHomeHash(stateHome)}`;
}

// Read the scheduler's structured registration, not its localized CLI output.
// A missing task is distinguishable from a denied/unavailable query by HRESULT.
const taskQueryScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$folder = $service.GetFolder('\')
try { $task = $folder.GetTask($taskName) }
catch {
  $exception = $_.Exception
  while ($exception -ne $null) {
    if ($exception.HResult -eq -2147024894) {
      '{"status":"missing"}'
      exit 0
    }
    $exception = $exception.InnerException
  }
  throw
}
`;

function powershellString(value) {
  return "'" + value.replaceAll("'", "''") + "'";
}

function runTaskPowerShell(script) {
  return execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
  ], { encoding: 'utf8', windowsHide: true, timeout: 15_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
}

function matchesPath(value, expected) {
  if (typeof value !== 'string') return false;
  const unquoted = value.trim().replace(/^"([^"]+)"$/, '$1');
  return win32.isAbsolute(unquoted) && normalizeWindowsTaskHome(unquoted) === normalizeWindowsTaskHome(expected);
}

/** Classify only the app's exact, same-user single-action launch chain. */
export function classifyWindowsDaemonTask(registration, vbsPath, systemRoot = process.env.SystemRoot) {
  if (registration?.status === 'missing') return 'missing';
  if (registration?.status !== 'present' || !Array.isArray(registration.actions)
    || !Array.isArray(registration.triggers) || typeof registration.enabled !== 'boolean'
    || typeof registration.ownerMatches !== 'boolean' || typeof registration.allowStartOnDemand !== 'boolean') return 'unavailable';
  const [action] = registration.actions;
  const executable = typeof action?.command === 'string' ? action.command.trim().replace(/^"([^"]+)"$/, '$1') : '';
  const isWscript = /^wscript(?:\.exe)?$/i.test(executable)
    || (systemRoot && ['System32', 'SysWOW64'].some((dir) => matchesPath(executable, win32.join(systemRoot, dir, 'wscript.exe'))));
  if (!registration.ownerMatches || registration.logonType !== 3 || registration.actions.length !== 1
    || action?.type !== 0 || !isWscript || !matchesPath(action.args, vbsPath)
    || (/\s/.test(action.args.trim()) && !/^"[^"]+"$/.test(action.args.trim()))) return 'foreign';
  if (!registration.enabled) return 'disabled';
  if (!registration.allowStartOnDemand) return 'manual';

  const triggers = registration.triggers;
  const hasBoot = triggers.some((t) => t.type === 8 && t.enabled);
  const hasLogon = triggers.some((t) => t.type === 9 && t.enabled && t.sameUser);
  const hasRecovery = triggers.some((t) => t.type === 1 && t.enabled && t.startBoundary
    && t.interval === 'PT1M' && !t.duration && !t.endBoundary);
  if (hasBoot && hasLogon && hasRecovery && registration.multipleInstances === 2
    && registration.restartInterval === 'PT1M' && registration.restartCount > 0
    && registration.executionTimeLimit === 'PT0S') return 'healthy';

  // Historical schtasks /Create /SC ONLOGON /RL HIGHEST registration.
  // Do not mistake a deliberately disabled/edited modern trigger for legacy.
  const [logon] = triggers;
  if (triggers.length === 1 && logon?.type === 9 && logon.enabled && logon.sameUser
    && !logon.startBoundary && !logon.interval && !logon.duration && !logon.endBoundary && (!logon.delay || logon.delay === 'PT0S')
    && registration.runLevel === 1 && registration.restartCount === 0
    && registration.multipleInstances === 2
    && registration.description === '') return 'legacy';
  return 'custom';
}

export function inspectWindowsDaemonTask(taskName, vbsPath, run = runTaskPowerShell) {
  try {
    const registration = JSON.parse(run(`$taskName = ${powershellString(taskName)}\n` + taskQueryScript + String.raw`
function IsCurrentUser([string]$id) {
  if (!$id) { return $false }
  try {
    if ($id -match '^S-1-') { $sid = $id }
    else { $sid = ([Security.Principal.NTAccount]::new($id)).Translate([Security.Principal.SecurityIdentifier]).Value }
    return $sid -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  } catch { return $false }
}
$definition = $task.Definition
$triggers = @(foreach ($trigger in $definition.Triggers) {
  $sameUser = $true
  $delay = ''
  if ([int]$trigger.Type -eq 9) {
    $sameUser = !$trigger.UserId -or (IsCurrentUser $trigger.UserId)
    $delay = [string]$trigger.Delay
  }
  @{
    type = [int]$trigger.Type; enabled = [bool]$trigger.Enabled; sameUser = $sameUser
    startBoundary = [string]$trigger.StartBoundary; endBoundary = [string]$trigger.EndBoundary
    interval = [string]$trigger.Repetition.Interval; duration = [string]$trigger.Repetition.Duration
    delay = $delay
  }
})
$actions = @(foreach ($action in $definition.Actions) {
  $entry = @{ type = [int]$action.Type }
  if ($entry.type -eq 0) { $entry.command = [string]$action.Path; $entry.args = [string]$action.Arguments }
  $entry
})
@{
  status = 'present'; xml = [string]$task.Xml; enabled = [bool]$task.Enabled
  ownerMatches = (IsCurrentUser $definition.Principal.UserId)
  logonType = [int]$definition.Principal.LogonType; runLevel = [int]$definition.Principal.RunLevel
  description = [string]$definition.RegistrationInfo.Description
  actions = $actions; triggers = $triggers
  allowStartOnDemand = [bool]$definition.Settings.AllowDemandStart
  multipleInstances = [int]$definition.Settings.MultipleInstances
  restartInterval = [string]$definition.Settings.RestartInterval; restartCount = [int]$definition.Settings.RestartCount
  executionTimeLimit = [string]$definition.Settings.ExecutionTimeLimit
} | ConvertTo-Json -Depth 5 -Compress
`));
    return { status: classifyWindowsDaemonTask(registration, vbsPath), xml: registration.xml };
  } catch {
    return { status: 'unavailable' };
  }
}

/** Update only the known legacy registration, retaining its principal and DACL. */
export function repairWindowsLegacyDaemonTask(taskName, inspection, run = runTaskPowerShell) {
  if (inspection.status !== 'legacy' || typeof inspection.xml !== 'string' || !inspection.xml) return false;
  try {
    const result = run(`$taskName = ${powershellString(taskName)}\n$expectedXml = ${powershellString(inspection.xml)}\n` + taskQueryScript + String.raw`
if (!$task.Enabled -or $task.Xml -cne $expectedXml) { throw 'task_changed' }
$definition = $task.Definition
$descriptor = $task.GetSecurityDescriptor(7)
$boot = $definition.Triggers.Create(8)
$boot.Enabled = $true
$timer = $definition.Triggers.Create(1)
$timer.StartBoundary = (Get-Date).AddMinutes(1).ToString('yyyy-MM-ddTHH:mm:ss')
$timer.Enabled = $true
$timer.Repetition.Interval = 'PT1M'
$definition.Settings.RestartInterval = 'PT1M'
$definition.Settings.RestartCount = 255
$definition.Settings.ExecutionTimeLimit = 'PT0S'
$definition.Settings.StartWhenAvailable = $true
# TASK_UPDATE | TASK_DONT_ADD_PRINCIPAL_ACE | TASK_IGNORE_REGISTRATION_TRIGGERS.
# Never create on an update race or change the existing security context.
$folder.RegisterTaskDefinition($task.Name, $definition, 52, $definition.Principal.UserId, $null, 3, $descriptor) | Out-Null
'updated'
`);
    return result.trim() === 'updated';
  } catch {
    return false;
  }
}

function launcherText(file) {
  try {
    const bytes = readFileSync(file);
    return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString('utf16le') : bytes.toString('utf8');
  } catch { return ''; }
}

/** Existing launcher artifacts are evidence that the app had managed this home. */
export function hasManagedWindowsLauncher(stateHome) {
  const vbs = launcherText(win32.join(stateHome, 'daemon-launcher.vbs'));
  const target = /^WshShell\.Run\s+"""([^"]+)""",\s*0,\s*(?:True|False)\s*$/im.exec(vbs)?.[1];
  return matchesPath(target, win32.join(stateHome, 'daemon-watchdog.cmd'))
    && existsSync(win32.join(stateHome, 'daemon-watchdog.cmd'));
}

/** Keep an existing, app-generated Startup fallback attached to its own home. */
export function hasManagedWindowsStartup(stateHome, defaultHome, taskName) {
  const startup = win32.join(win32.dirname(defaultHome), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  const cmd = launcherText(win32.join(startup, `${taskName}.cmd`));
  const target = /^start "" \/min wscript "([^"]+)"\s*$/im.exec(cmd)?.[1];
  return matchesPath(target, win32.join(stateHome, 'daemon-launcher.vbs'));
}

const WATCHDOG_FILE = 'daemon-watchdog.cmd';

function normalizeHome(homePath) {
  return win32.resolve(String(homePath).replaceAll('/', '\\')).replace(/[\\]+$/, '').toLowerCase();
}

export function canonicalWatchdogPath(homePath) {
  return `${normalizeHome(homePath)}\\${WATCHDOG_FILE}`;
}

/**
 * Match one watchdog command line to one state home.  A default-home legacy
 * command that names only `daemon-watchdog.cmd` remains reclaimable, but a
 * command carrying any path is never treated as legacy: it must match the
 * requested canonical artifact exactly.
 */
export function watchdogCommandLineMatchesHome(commandLine, stateHome, defaultStateHome = stateHome) {
  const normalized = String(commandLine ?? '').replaceAll('/', '\\').toLowerCase();
  const marker = WATCHDOG_FILE;
  const markerIndex = normalized.indexOf(marker);
  if (markerIndex < 0) return false;
  if (normalized.includes(canonicalWatchdogPath(stateHome))) return true;
  if (normalizeHome(stateHome) !== normalizeHome(defaultStateHome)) return false;
  const preceding = normalized[markerIndex - 1] ?? '';
  // A slash or drive separator immediately before the artifact means the
  // command contains a recognizable path belonging to some home.
  return preceding !== '\\' && preceding !== ':';
}

/**
 * Match a daemon process command line to one state home.  Unlike watchdogs,
 * daemon processes have no safe legacy no-path exception: a package path by
 * itself does not identify which HOME owns the process.  Callers therefore
 * must only kill a process when its command line contains the canonical state
 * directory (for example an IMCODES_HOME/--home argument).  A command that
 * names another state directory can never match by prefix or substring.
 */
export function daemonCommandLineMatchesHome(commandLine, stateHome, defaultStateHome = stateHome) {
  const normalized = String(commandLine ?? '').replaceAll('/', '\\').toLowerCase();
  const target = normalizeHome(stateHome);
  // Require a path boundary after the canonical state home.  This prevents
  // C:\\Temp\\lock from matching C:\\Temp\\lock2 while still accepting a
  // quoted path followed by a switch, separator, or end of command line.
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetRe = new RegExp(`(?:^|[\\s"'=])${escaped}(?=$|[\\s"'/\\\\])`, 'i');
  return targetRe.test(normalized);
}

/** Parse PID/command-line process listings through the daemon matcher. */
export function parseDaemonProcessListing(output, stateHome, defaultStateHome = stateHome) {
  const pids = new Set();
  let pendingPid = null;
  let pendingCommand = '';
  const flush = () => {
    if (pendingPid !== null && daemonCommandLineMatchesHome(pendingCommand, stateHome, defaultStateHome)) {
      pids.add(pendingPid);
    }
    pendingPid = null;
    pendingCommand = '';
  };
  for (const raw of String(output ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (line.includes('\t')) {
      const [pidText, ...commandParts] = line.split('\t');
      const pid = Number.parseInt(pidText.trim(), 10);
      if (Number.isFinite(pid) && pid > 0
        && daemonCommandLineMatchesHome(commandParts.join('\t'), stateHome, defaultStateHome)) {
        pids.add(pid);
      }
      continue;
    }
    const pidMatch = line.match(/^ProcessId=(\d+)$/i);
    if (pidMatch) { pendingPid = Number.parseInt(pidMatch[1], 10); continue; }
    const commandMatch = line.match(/^CommandLine=(.*)$/i);
    if (commandMatch) { pendingCommand = commandMatch[1]; continue; }
  }
  flush();
  return [...pids];
}

/** Parse PowerShell tab output or WMIC key/value blocks and apply the matcher. */
export function parseWatchdogProcessListing(output, stateHome, defaultStateHome = stateHome) {
  const pids = new Set();
  let pendingPid = null;
  let pendingCommand = '';
  const flush = () => {
    if (pendingPid !== null && watchdogCommandLineMatchesHome(pendingCommand, stateHome, defaultStateHome)) {
      pids.add(pendingPid);
    }
    pendingPid = null;
    pendingCommand = '';
  };
  for (const raw of String(output ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (line.includes('\t')) {
      const [pidText, ...commandParts] = line.split('\t');
      const pid = Number.parseInt(pidText.trim(), 10);
      if (Number.isFinite(pid) && pid > 0
        && watchdogCommandLineMatchesHome(commandParts.join('\t'), stateHome, defaultStateHome)) {
        pids.add(pid);
      }
      continue;
    }
    const pidMatch = line.match(/^ProcessId=(\d+)$/i);
    if (pidMatch) { pendingPid = Number.parseInt(pidMatch[1], 10); continue; }
    const commandMatch = line.match(/^CommandLine=(.*)$/i);
    if (commandMatch) { pendingCommand = commandMatch[1]; continue; }
  }
  flush();
  return [...pids];
}
