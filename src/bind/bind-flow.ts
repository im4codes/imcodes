import { readFile, rm, writeFile, mkdir } from 'fs/promises';
import { existsSync as existsSyncFs, readFileSync as readFileSyncFs, realpathSync as realpathSyncFs } from 'fs';
import { dirname, join } from 'path';
import { homedir, hostname } from 'os';
import { execSync } from 'child_process';
import logger from '../util/logger.js';
import { restartWindowsDaemon } from '../util/windows-daemon.js';
import { resolveDaemonLaunchTarget, renderSystemdExecStart } from '../util/launch-target.js';
import { planMacosPlistProgramArguments, renderMacosLaunchAgentPlist, resolveMacosDaemonLaunchFacts } from '../util/macos-launch-agent.js';
import { enableSystemdUserLinger, formatSystemdLingerFailureMessage } from '../util/systemd-linger.js';
import { ensureLinuxDaemonKeepalive } from '../util/linux-keepalive.js';
import { renderRecoveryExecStart, renderSystemdStartLimitBlock, renderSystemdTerminalDiagnostics } from '../util/systemd-unit.js';
import { installRecoveryUnits } from '../util/systemd-recovery-install.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
import { resolvePosixDaemonServicePaths } from '../util/posix-daemon-service.js';
import { daemonFatalReportNodeOptions } from '../../shared/daemon-memory-guard.js';
import { reportExcludeEnvFlagUsable } from '../util/report-privacy.js';
import {
  computePortForwardIdentityFingerprint,
  loadOrCreatePortForwardIdentity,
} from '../daemon/port-forward-crypto.js';
import { PORT_FORWARD_IDENTITY_BASENAME } from '../daemon/port-forward-trust-cli.js';
import { WELCOME_SENTINEL_FILENAME } from '../../shared/welcome-sdk-order.js';
import {
  installLocalControlledNodeOnBind,
  type InstallLocalControlledNodeDeps,
} from './bind-controlled-node.js';
import {
  detectBackendWith,
  type TerminalBackend,
} from '../agent/tmux-backend-detect.js';

/** Resolve the instance state directory lazily so scoped daemons never read or
 * write the default user's credentials when IMCODES_HOME is overridden. */
function credentialsDir(): string { return resolveImcodesHome(); }
function credentialsPath(): string { return join(credentialsDir(), 'server.json'); }

interface ServerCredentials {
  serverId: string;
  token: string;
  workerUrl: string;
  serverName: string;
  boundAt: number;
}

/** Remove an old or unscoped Welcome sentinel when binding creates a different serverId. */
export async function clearStaleWelcomeSentinel(sentinelPath: string, serverId: string): Promise<boolean> {
  if (!existsSyncFs(sentinelPath)) return false;
  try {
    const raw = readFileSyncFs(sentinelPath, 'utf8');
    const parsed = JSON.parse(raw) as { serverId?: unknown } | null;
    if (parsed && typeof parsed === 'object' && typeof parsed.serverId === 'string' && parsed.serverId.trim() === serverId) {
      return false;
    }
  } catch {
    // Unparseable sentinel should not suppress Welcome bootstrap for a newly bound server.
  }
  await rm(sentinelPath, { force: true }).catch(() => {});
  return true;
}

export interface BindFlowOptions {
  force?: boolean;
  skipControlledNode?: boolean;
  withRemoteDesktop?: boolean;
  controlledNodeDeps?: InstallLocalControlledNodeDeps;
}

/**
 * Main entry point.
 * Usage: imcodes bind https://app.im.codes/bind/<apiKey> [device-name]
 */
export async function bindFlow(bindUrl: string, deviceName?: string, opts?: BindFlowOptions): Promise<void> {
  // Parse the bind URL
  let url: URL;
  try {
    url = new URL(bindUrl);
  } catch {
    console.error('Invalid URL. Usage: imcodes bind https://app.im.codes/bind/<api-key> [device-name]');
    process.exit(1);
  }

  const pathParts = url.pathname.split('/').filter(Boolean); // ['bind', '<apiKey>']
  if (pathParts[0] !== 'bind' || !pathParts[1]) {
    console.error('Invalid bind URL format. Expected: https://<worker>/bind/<api-key>');
    process.exit(1);
  }

  const apiKey = pathParts[1];
  const workerUrl = url.origin;
  const serverName = deviceName ?? hostname();

  // Check if already bound
  const existing = await loadCredentials();
  if (existing && existing.workerUrl === workerUrl) {
    // Verify if current token is still valid
    const verifyRes = await fetch(`${workerUrl}/api/bind/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId: existing.serverId, token: existing.token }),
    }).catch(() => null);

    if (verifyRes?.ok) {
      // Already bound — auto-rebind to update the token and name
      console.log(`Already bound as "${existing.serverName}". Re-binding as "${serverName}"...`);
      const rebindRes = await fetch(`${workerUrl}/api/bind/rebind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({ serverId: existing.serverId, serverName }),
      });
      if (!rebindRes.ok) {
        const body = await rebindRes.text().catch(() => '');
        console.error(`Rebind failed: ${rebindRes.status} ${body}`);
        process.exit(1);
      }
      const { token } = await rebindRes.json() as { token: string };
      const creds: ServerCredentials = { serverId: existing.serverId, token, workerUrl, serverName, boundAt: Date.now() };
      await mkdir(credentialsDir(), { recursive: true });
      await writeFile(credentialsPath(), JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 });
      console.log(`\nRe-bound! Device "${serverName}" updated.`);
      await ensureServiceInstalled();
      restartDaemon();
      await installLocalControlledNodeOnBind(
        {
          workerUrl,
          apiKey,
          serverId: existing.serverId,
          isRebind: true,
          force: opts?.force,
          skipControlledNode: opts?.skipControlledNode,
          withRemoteDesktop: opts?.withRemoteDesktop,
        },
        opts?.controlledNodeDeps,
      );
      return;
    }
    // Token invalid (server deleted) — fall through to normal bind but keep same serverId not possible,
    // so just create a new server entry
    console.log('Previous bind is no longer valid (server was deleted). Creating new server entry...');
  }

  console.log(`Binding "${serverName}" to ${workerUrl}...`);

  // One-shot bind — no code dance needed
  const res = await fetch(`${workerUrl}/api/bind/direct`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ serverName }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`Bind failed: ${res.status} ${body}`);
    process.exit(1);
  }

  const { serverId, token } = await res.json() as { serverId: string; token: string };

  // Save credentials (0600 permissions)
  const creds: ServerCredentials = { serverId, token, workerUrl, serverName, boundAt: Date.now() };
  await mkdir(credentialsDir(), { recursive: true });
  await writeFile(credentialsPath(), JSON.stringify(creds, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (!existing || existing.serverId !== serverId) {
    await clearStaleWelcomeSentinel(join(credentialsDir(), WELCOME_SENTINEL_FILENAME), serverId);
  }
  const pfIdentity = loadOrCreatePortForwardIdentity(join(credentialsDir(), PORT_FORWARD_IDENTITY_BASENAME));
  const pfFingerprint = computePortForwardIdentityFingerprint(pfIdentity.publicKeyB64);
  logger.info({ serverId, serverName }, 'Daemon bound');

  await ensureServiceInstalled();
  await installLocalControlledNodeOnBind(
    {
      workerUrl,
      apiKey,
      serverId,
      isRebind: false,
      force: opts?.force,
      skipControlledNode: opts?.skipControlledNode,
      withRemoteDesktop: opts?.withRemoteDesktop,
    },
    opts?.controlledNodeDeps,
  );

  console.log(`\nBound! Device "${serverName}" (${serverId}) is ready.`);
  console.log(`Port-forward identity key: ${pfIdentity.publicKeyB64} (${pfFingerprint})`);
  console.log(`Open ${workerUrl} to see it online.`);
}

function restartDaemon(): void {
  try {
    const service = resolvePosixDaemonServicePaths();
    if (process.platform === 'darwin') {
      const plist = service.launchAgentPath;
      execSync(`launchctl unload "${plist}" 2>/dev/null; launchctl load -w "${plist}"`, { stdio: 'ignore' });
    } else if (process.platform === 'linux') {
      const userService = service.systemdUnitPath;
      if (existsSyncFs(userService)) {
        execSync(`systemctl --user restart ${service.systemdUnitName}`, { stdio: 'ignore' });
      } else {
        throw new Error('No user service found');
      }
    } else if (process.platform === 'win32') {
      if (!restartWindowsDaemon()) throw new Error('watchdog not available');
    }
    console.log('Daemon restarted.');
  } catch {
    console.log('Could not restart daemon automatically. Run "imcodes restart" manually.');
  }
}

// writeWindowsWatchdogFiles now delegates to the centralized launch-artifacts module.
async function writeWindowsWatchdogFiles(): Promise<import('../util/windows-launch-artifacts.js').LaunchPaths> {
  const {
    resolveLaunchPaths,
    assertWindowsLaunchIdentity,
    writeWatchdogCmd,
    writeVbsLauncher,
    rotateWatchdogLog,
  } = await import('../util/windows-launch-artifacts.js');
  const paths = resolveLaunchPaths();
  try {
    assertWindowsLaunchIdentity(paths);
  } catch (error) {
    logger.error({ error, watchdogPath: paths.watchdogPath }, 'Refusing to write default Windows daemon artifacts from a scoped instance');
    throw error;
  }
  await writeWatchdogCmd(paths);
  await writeVbsLauncher(paths);
  await rotateWatchdogLog(paths);
  return paths;
}

async function installWindowsStartup(): Promise<void> {
  const paths = await writeWindowsWatchdogFiles();

  const { windowsDaemonTaskName } = await import('../util/windows-launch-artifacts.js');
  const taskName = windowsDaemonTaskName(paths);
  const scoped = taskName !== 'imcodes-daemon';
  const startupStem = scoped ? taskName : 'imcodes-daemon';

  // Remove legacy Startup folder CMD/VBS if present
  const startupDir = join(homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  for (const old of [`${startupStem}.cmd`, `${startupStem}.vbs`]) {
    try { await import('fs/promises').then((fs) => fs.unlink(join(startupDir, old))); } catch { /* ignore */ }
  }

  // Replace legacy ONLOGON-only registrations with a durable Task Scheduler
  // definition: boot + logon + one-minute liveness trigger, direct ownership
  // of the waiting VBS/watchdog process, and failure restart policy.
  const { installWindowsScheduledTask } = await import('../util/windows-launch-artifacts.js');
  if (!installWindowsScheduledTask(paths)) {
    // schtasks may require elevation — fall back to startup folder CMD
    console.warn('Task Scheduler registration failed (may need admin). Falling back to Startup folder.');
    await mkdir(startupDir, { recursive: true });
    const cmdPath = join(startupDir, `${startupStem}.cmd`);
    const cmd = `@echo off\r\nchcp 65001 >nul 2>&1\r\nstart "" /min wscript "${paths.vbsPath}"\r\n`;
    await writeFile(cmdPath, cmd, 'utf8');
    return;
  }
}

/** Ensure terminal backend + system service are installed. Shared by bind and re-bind. */
async function ensureServiceInstalled(): Promise<void> {
  if (process.platform === 'win32') {
    const { BACKEND } = await import('../agent/tmux.js');
    if ((BACKEND as string) !== 'conpty') {
      await ensureWezTerm();
    }
    // ConPTY is built-in on Windows 10+, nothing to install
  } else {
    await ensureTmux();
  }

  // A scoped POSIX daemon deliberately has no launchd/systemd registration.
  // Registering a per-instance plist under the user's LaunchAgents directory
  // still mutates the default service domain (and launchd may respawn it as
  // root), so scoped instances stay foreground/manual like the Windows guard.
  if (process.platform === 'darwin' || process.platform === 'linux') {
    const service = resolvePosixDaemonServicePaths();
    if (service.scoped) {
      console.log('Scoped daemon: skipped POSIX service installation to preserve default-service isolation.');
      return;
    }
  }

  if (process.platform === 'darwin') {
    await installLaunchAgent();
    console.log('\nDaemon installed as a launch agent — starts automatically on login.');
  } else if (process.platform === 'linux') {
    await installSystemdService();
    console.log('\nDaemon installed as a systemd user service — starts automatically on login.');
  } else if (process.platform === 'win32') {
    await installWindowsStartup();
    console.log('\nDaemon installed as a scheduled watchdog — starts at boot/logon and self-recovers.');
    // Immediately start the daemon (don't wait for next login).  Use the
    // single reusable ensureDaemonRunning() that handles all edge cases:
    // orphan daemons holding the named pipe, crash-loop watchdogs, etc.
    const { ensureDaemonRunning } = await import('../util/windows-daemon.js');
    if (ensureDaemonRunning(process.pid)) {
      console.log('Daemon started.');
    } else {
      console.log('Note: Daemon task installed but did not become healthy; run "imcodes repair-watchdog" as administrator.');
    }
  } else {
    console.log('\nRun "imcodes start" to start the daemon.');
  }
}

async function ensureWezTerm(): Promise<void> {
  try {
    execSync('wezterm --version', { stdio: 'ignore' });
    return;
  } catch {
    // not found
  }
  console.error('\n╭─────────────────────────────────────────────────────╮');
  console.error('│  WezTerm is required on Windows                     │');
  console.error('╰─────────────────────────────────────────────────────╯');
  console.error('\nInstall via winget (recommended):');
  console.error('  winget install wez.wezterm\n');
  console.error('Or via Chocolatey:');
  console.error('  choco install wezterm\n');
  console.error('Or download manually:');
  console.error('  https://wezfurlong.org/wezterm/installation.html\n');
  console.error('After installing, add WezTerm to PATH:');
  console.error('  [Environment]::SetEnvironmentVariable("Path", $env:Path + ";C:\\Program Files\\WezTerm", "User")\n');
  console.error('Then restart your terminal and re-run:');
  console.error('  imcodes bind <url>\n');
  process.exit(1);
}

export async function ensureTmux(options?: {
  detectBackend?: () => TerminalBackend;
  warn?: (message: string) => void;
}): Promise<TerminalBackend> {
  const detect = options?.detectBackend ?? (() => detectBackendWith({ moduleUrl: import.meta.url }));
  const warn = options?.warn ?? ((message: string) => console.warn(message));
  const backend = detect();
  if (backend !== 'none') {
    return backend;
  }
  warn(
    'Warning: No terminal multiplexer (tmux/wezterm) found. '
    + 'Continuing bind — SDK/transport sessions do not require tmux. '
    + 'Install tmux later (e.g. apt install tmux or brew install tmux) only if you need legacy tmux terminal sessions.',
  );
  return 'none';
}

async function installLaunchAgent(): Promise<void> {
  const service = resolvePosixDaemonServicePaths();
  if (service.scoped) {
    console.log('Scoped daemon: skipped launchd service installation to preserve default-service isolation.');
    return;
  }
  const logPath = join(credentialsDir(), 'daemon.log');
  const launchAgentsDir = join(homedir(), 'Library', 'LaunchAgents');

  // The launch agent runs the node binary itself (shared/macos-daemon-launch.ts): macOS attributes Full Disk Access to the program
  // launchd starts, and a script in front of node makes that `/usr/bin/env`. The self-healing runs inside node (bin/imcodes-launch.mjs).
  // A node binary a re-bind finds in the existing plist is kept, so a grant the user already made keeps applying.
  let existingPlist: string | undefined;
  try { existingPlist = readFileSyncFs(service.launchAgentPath, 'utf8'); } catch { /* first install */ }
  const programArguments = planMacosPlistProgramArguments(resolveMacosDaemonLaunchFacts(), existingPlist);
  let launchProgram = programArguments[0]!;
  try { launchProgram = realpathSyncFs(launchProgram); } catch { /* the path is checked at start */ }

  const plist = renderMacosLaunchAgentPlist({
    label: service.launchAgentLabel,
    programArguments,
    logPath,
    pathEnv: process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    home: homedir(),
    // See bind-flow.ts.installSystemdService for rationale on these flags (V8 lazy-GC + heap-limit OOM cascade on production daemons).
    nodeOptions: `--expose-gc --max-old-space-size=8192 ${daemonFatalReportNodeOptions(service.stateHome, 'plain', reportExcludeEnvFlagUsable(launchProgram))}`,
  });

  await mkdir(launchAgentsDir, { recursive: true });
  await writeFile(service.launchAgentPath, plist, 'utf8');

  // Migrate: unload and remove old cc.imcodes.daemon plist if present
  const { existsSync, unlinkSync } = await import('fs');
  if (!service.scoped && existsSync(service.legacyLaunchAgentPath)) {
    try { execSync(`launchctl unload "${service.legacyLaunchAgentPath}" 2>/dev/null`, { stdio: 'ignore' }); } catch { /* ok */ }
    try { unlinkSync(service.legacyLaunchAgentPath); } catch { /* ok */ }
    console.log('Removed old cc.imcodes.daemon.plist');
  }

  // Unload existing (ignore error), then load fresh
  try { execSync(`launchctl unload "${service.launchAgentPath}" 2>/dev/null`, { stdio: 'ignore' }); } catch { /* ok */ }
  execSync(`launchctl load -w "${service.launchAgentPath}"`);
  console.log(`Launch agent loaded: ${service.launchAgentPath}`);
}

async function installSystemdService(): Promise<void> {
  const service = resolvePosixDaemonServicePaths();
  if (service.scoped) {
    console.log('Scoped daemon: skipped systemd service installation to preserve default-service isolation.');
    return;
  }
  const logPath = join(credentialsDir(), 'daemon.log');
  const serviceDir = join(homedir(), '.config', 'systemd', 'user');
  const servicePath = service.systemdUnitPath;

  // Prefer the self-healing launcher when this install ships it. See
  // `src/util/launch-target.ts` for rationale.
  const target = resolveDaemonLaunchTarget();

  const unit = `[Unit]
Description=IM.codes Daemon${service.scoped ? ` (${service.stateHome})` : ''}
After=network.target
${renderSystemdStartLimitBlock()}

[Service]
ExecStart=${renderSystemdExecStart(target)}
Restart=always
RestartSec=5
KillMode=control-group
OOMPolicy=continue
${renderSystemdTerminalDiagnostics()}
TimeoutStopSec=45s
SendSIGKILL=yes
Environment=PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}
Environment=HOME=${homedir()}
${service.scoped ? `Environment=IMCODES_HOME=${service.stateHome}
Environment=IMCODES_DEFAULT_HOME=${dirname(service.defaultHome)}
` : ''}
# --expose-gc lets the daemon's startGcPoller proactively trigger major
# GC, keeping RSS bounded near the live working set. Without this flag,
# V8 lazy major GC lets old-gen garbage accumulate to many GB before
# collection. Observed 779 MB of unreachable garbage freed in a single
# GC cycle on a self-hosted production daemon (211, 2026-05-10),
# correlating with the OOM cascade behind the always-offline symptom.
# --max-old-space-size=8192 raises the V8 heap ceiling from the 4 GB
# default so transient working-set spikes (transformers tokenizer,
# large timeline batches) cannot OOM during the GC poll interval.
# Both can be overridden via a drop-in.
Environment="NODE_OPTIONS=--expose-gc --max-old-space-size=8192 ${daemonFatalReportNodeOptions(service.stateHome, 'systemd', reportExcludeEnvFlagUsable(target.program))}"
# MALLOC_ARENA_MAX=2 caps glibc's per-thread malloc arenas. On multi-core
# hosts glibc permits up to 8×cores arenas; native thread pools
# (onnxruntime embedding inference, sharp/libvips image work) scatter
# allocations across ~64 MB arenas that are never returned to the OS, so
# RSS plateaus near ~1 GB while V8 heapUsed is only ~250 MB and forced GC
# cannot move it (measured on 215, 24 cores, 2026-05-31). Caps the count
# at 2. glibc-only (no-op on macOS) and unsettable from JS — glibc reads
# it at process init — so it MUST live in the unit environment.
Environment="MALLOC_ARENA_MAX=2"
StandardOutput=append:${logPath}
StandardError=append:${logPath}

[Install]
WantedBy=default.target
`;

  await mkdir(serviceDir, { recursive: true });
  await writeFile(servicePath, unit, 'utf8');

  execSync('systemctl --user daemon-reload', { stdio: 'inherit' });
  execSync(`systemctl --user enable --now ${service.systemdUnitName}`, { stdio: 'inherit' });

  // External recovery trigger. Installed as its own timer/oneshot pair so it can
  // still act when imcodes.service itself is wedged falsely-active.
  if (!service.scoped) {
    const recovery = installRecoveryUnits(renderRecoveryExecStart(process.execPath, process.argv[1]));
    if (recovery.serviceWritten || recovery.timerWritten) {
      console.log('Installed daemon recovery timer (imcodes-recovery.timer).');
    }
  } else {
    console.log('Scoped daemon: skipped the shared recovery timer to preserve default-service isolation.');
  }

  const linger = enableSystemdUserLinger();
  if (linger.ok) {
    console.log(`Systemd user-linger enabled for ${linger.user} (daemon survives logout).`);
  } else {
    console.log(`Note: ${formatSystemdLingerFailureMessage(linger.user)}`);
    console.log('The daemon may stop when you log out until this is fixed.');
  }
  if (!service.scoped) {
    ensureLinuxDaemonKeepalive({
      skipUnitRepair: true,
      skipRecovery: true,
      skipLinger: true,
    });
  }
  console.log(`Systemd user service installed: ${servicePath}`);
}

export async function loadCredentials(): Promise<ServerCredentials | null> {
  try {
    const raw = await readFile(credentialsPath(), 'utf8');
    return JSON.parse(raw) as ServerCredentials;
  } catch {
    return null;
  }
}
