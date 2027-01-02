#!/usr/bin/env node
// ── GLOBAL ERROR HANDLERS — registered FIRST, before anything else ────────
// The daemon must NEVER die from an unhandled error. node-pty in particular
// throws synchronously from socket event handlers (e.g. resize on a dead pty)
// which propagates as uncaughtException.  These handlers MUST be installed
// before any module imports that might trigger such errors.
//
// We use console.error here (not the pino logger) because the logger module
// hasn't been loaded yet at this point.  These are global last-resort
// handlers; structured logging is fine to skip — what matters is that the
// process does NOT exit.
/**
 * Forward an error to all connected browsers via the global ServerLink.
 * Falls back to console-only when the link isn't ready yet.  This is the
 * single channel for surfacing uncaught daemon errors to end users so they
 * are never left wondering "why isn't anything working?".
 */
function forwardDaemonError(kind: 'uncaughtException' | 'unhandledRejection' | 'warning', err: unknown): void {
  const link = (globalThis as typeof globalThis & {
    __imcodesGlobalServerLink?: { send: (msg: unknown) => void };
  }).__imcodesGlobalServerLink;
  if (!link) return;
  try {
    const message = err instanceof Error
      ? err.message
      : (err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err));
    const stack = err instanceof Error ? err.stack : undefined;
    link.send({
      type: 'daemon.error',
      kind,
      message,
      stack,
      ts: Date.now(),
    });
  } catch {
    // ServerLink not connected — only console will show this error
  }
}

process.on('uncaughtException', (err) => {
  console.error('[imcodes-daemon] UNCAUGHT EXCEPTION (daemon stays alive):', err && (err.stack ?? err));
  forwardDaemonError('uncaughtException', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[imcodes-daemon] UNHANDLED REJECTION (daemon stays alive):', reason);
  forwardDaemonError('unhandledRejection', reason);
});
// Also catch warnings — node-pty sometimes emits MaxListenersExceededWarning
// which we want to log but not crash on.
process.on('warning', (warning) => {
  // node:sqlite emits an ExperimentalWarning on first load in every thread
  // (main + each SQLite worker); it's non-actionable noise (the bundled SQLite
  // is already current) and is suppressed at `emitWarning` for the threads we
  // control. Filter here too as defense-in-depth so it can never reach the
  // daemon log even if some path loads node:sqlite before the shim installs.
  if (warning.name === 'ExperimentalWarning' && /SQLite is an experimental feature/i.test(warning.message)) {
    return;
  }
  console.warn('[imcodes-daemon] warning:', warning.name, warning.message);
  // Don't forward warnings — too noisy.
});

import { sendCommandText, validateSendCommandRequest } from '../shared/send-command-mode.js';
import {
  SEND_CALLBACK_CLI_FLAGS,
  SEND_CALLBACK_ERRORS,
  SEND_CALLBACK_LIMITS,
  parseCallbackHeaderEntry,
  parseCallbackMetaJson,
  validateSendCallbackRequest,
  type SendCallbackConfig,
} from '../shared/send-callback.js';
import { Argument, Command } from 'commander';
// These modules are imported lazily to avoid eager tmux backend detection on Windows.
// Commands like `bind` don't need tmux/conpty and shouldn't crash when node-pty is missing.
// Use dynamic import() at point of use instead of top-level imports.
import { bindFlow, loadCredentials } from './bind/bind-flow.js';
import logger from './util/logger.js';
import { execFileSync, execSync } from 'child_process';
import { cpus, freemem, homedir, loadavg, totalmem } from 'os';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { resolve, join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { IMCODES_EXTERNAL_CLI_SENDER } from '../shared/imcodes-send.js';
import { printDirectSendResult, printSendResult } from './cli/send-output.js';
import { runAuditReplyCommand } from './cli/audit-reply.js';
import { postToHookServer } from './cli/hook-client.js';
import { runSendCommand } from './cli/send-command.js';
import { resolveCallbackDocInput, runSendCallback } from './cli/send-callback.js';
import { resolveLiveHookPort } from './daemon/hook-port.js';
import { MACOS_LAUNCH_MIGRATION_MODE } from '../shared/macos-daemon-launch.js';
import {
  DAEMON_SERVER_LINK_FRESH_MS,
  formatDurationSeconds,
  getDaemonServerLinkFreshness,
  readDaemonFilesystemSpace,
  readDaemonRestartCount,
  readDaemonRuntimeStatus,
  readPersistedDaemonUptimeSeconds,
  readProcessRssBytes,
  readProcessUptimeSeconds,
  type DaemonFilesystemSpace,
  type DaemonResourceSnapshot,
  type DaemonRuntimeStatus,
  type DaemonServerLinkFreshness,
} from './util/daemon-status.js';

import { PROJECT_ROOT } from './util/project-root.js';
import { asReleaseChannel, getReleaseChannel } from '../shared/imcodes-version.js';
import { DAEMON_UPGRADE_TARGET_LATEST } from '../shared/daemon-upgrade.js';
import { INSTALLER_CONFIG_BASENAME, normalizeRegistryBase } from '../shared/installer-contract.js';
import {
  daemonProcessAppearsRunning,
  isMigrationLockOwner,
  isRecordedProcessIdentityCurrent,
  readInstanceLockMetadata,
  type InstanceLockMetadata,
} from './daemon/instance-lock.js';
import { markNonDaemonProcess } from './daemon/process-role.js';
import { resolveImcodesHome } from './util/windows-daemon-lock.js';
import { resolvePosixDaemonServicePaths } from './util/posix-daemon-service.js';
import { repairInstalledSystemdServiceUnit } from './util/systemd-unit-repair.js';
import { imcodesStateDir } from './util/imcodes-state-dir.js';

const { version } = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8')) as { version: string };

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)}${units[unit]}`;
}

function formatDaemonLinkStatus(
  runtimeStatus: DaemonRuntimeStatus | null,
  freshness: DaemonServerLinkFreshness,
): string {
  const link = runtimeStatus?.serverLink;
  const eventLoop = runtimeStatus?.eventLoop;
  const stallAgeMs = eventLoop ? Math.max(0, Date.now() - eventLoop.lastStallAt) : Infinity;
  if (eventLoop && eventLoop.lastStallMs >= 100 && stallAgeMs <= DAEMON_SERVER_LINK_FRESH_MS) {
    const phase = eventLoop.phase ? ` (phase ${eventLoop.phase})` : '';
    const duration = eventLoop.lastStallMs < 1_000
      ? `${Math.round(eventLoop.lastStallMs)}ms`
      : formatDurationSeconds(Math.floor(eventLoop.lastStallMs / 1000));
    return `\x1b[31mevent loop blocked ${duration}${phase}\x1b[0m`;
  }
  if (!link || freshness.status === 'unknown') return '\x1b[33munknown\x1b[0m (no link health report yet)';
  const proofSuffix = freshness.staleMs !== null
    ? `, last proof ${formatDurationSeconds(Math.floor(freshness.staleMs / 1000))} ago`
    : '';
  const errorSuffix = link.lastError ? `, ${link.lastError}` : '';
  if (freshness.status === 'connected') return `\x1b[32mconnected\x1b[0m${proofSuffix}`;
  if (freshness.status === 'stale') return `\x1b[31mstale\x1b[0m (state ${link.state}${proofSuffix}${errorSuffix})`;
  if (freshness.status === 'connecting') return `\x1b[33mconnecting\x1b[0m${proofSuffix}${errorSuffix}`;
  return `\x1b[31mdisconnected\x1b[0m${proofSuffix}${errorSuffix}`;
}

interface SystemResourcesView {
  memUsedBytes: number;
  memTotalBytes: number;
  memUsedPercent: number;
  load: { '1m': number; '5m': number; '15m': number } | null;
  cpuCount: number;
}

function collectSystemResources(): SystemResourcesView {
  const memTotalBytes = totalmem();
  const memFreeBytes = freemem();
  const memUsedBytes = Math.max(0, memTotalBytes - memFreeBytes);
  const memUsedPercent = memTotalBytes > 0 ? Math.round((memUsedBytes / memTotalBytes) * 100) : 0;
  // loadavg() returns [0,0,0] on Windows — surface it as null rather than fake zeros.
  const raw = process.platform === 'win32' ? null : loadavg();
  return {
    memUsedBytes,
    memTotalBytes,
    memUsedPercent,
    load: raw ? { '1m': +raw[0].toFixed(2), '5m': +raw[1].toFixed(2), '15m': +raw[2].toFixed(2) } : null,
    cpuCount: cpus().length,
  };
}

function formatDaemonMemory(
  resources: DaemonResourceSnapshot | null,
  liveRssBytes: number | null,
  nowMs: number = Date.now(),
): string {
  // RSS is read live from the OS at view time; only the V8 heap breakdown comes
  // from the daemon's self-reported snapshot (a process's heap is invisible to
  // any other process).
  const rss = liveRssBytes ?? resources?.rssBytes ?? null;
  const rssStr = rss !== null ? `rss ${formatBytes(rss)}` : 'rss n/a';
  if (!resources) {
    return `${rssStr} · heap \x1b[33mn/a\x1b[0m (restart daemon to report heap)`;
  }
  const ageSec = Math.max(0, Math.floor((nowMs - resources.capturedAt) / 1000));
  const heapPct = resources.heapTotalBytes > 0
    ? Math.round((resources.heapUsedBytes / resources.heapTotalBytes) * 100)
    : 0;
  return `heap ${formatBytes(resources.heapUsedBytes)} / ${formatBytes(resources.heapTotalBytes)} (${heapPct}%)`
    + ` · ${rssStr}`
    + ` · ext ${formatBytes(resources.externalBytes)}`
    + ` \x1b[90m(heap ${formatDurationSeconds(ageSec)} ago)\x1b[0m`;
}

function formatSystemResources(s: SystemResourcesView): string {
  const memColor = s.memUsedPercent >= 95 ? '\x1b[31m' : s.memUsedPercent >= 85 ? '\x1b[33m' : '';
  const memReset = memColor ? '\x1b[0m' : '';
  const load = s.load ? ` · load ${s.load['1m']} ${s.load['5m']} ${s.load['15m']}` : '';
  return `mem ${formatBytes(s.memUsedBytes)} / ${formatBytes(s.memTotalBytes)} ${memColor}(${s.memUsedPercent}%)${memReset}${load} · ${s.cpuCount} cpu`;
}

function formatTransportQueueStatus(runtimeStatus: DaemonRuntimeStatus | null): string {
  const queues = runtimeStatus?.diagnostics?.transportQueues;
  if (!queues) return '\x1b[33munknown\x1b[0m';
  const color = queues.totalPendingCount > 0 || queues.totalResendCount > 0 ? '\x1b[33m' : '\x1b[32m';
  const busy = queues.totalActiveDispatchCount > 0 ? ` · active ${queues.totalActiveDispatchCount}` : '';
  const stuck = queues.sessions
    .filter((session) => session.pendingCount > 0 || session.resendCount > 0)
    .slice(0, 3)
    .map((session) => {
      const pending = session.pendingCount > 0 ? `pending=${session.pendingCount}` : '';
      const resend = session.resendCount > 0 ? `resend=${session.resendCount}` : '';
      return `${session.sessionName}(${[pending, resend].filter(Boolean).join(',')})`;
    });
  const suffix = stuck.length > 0 ? ` · ${stuck.join(' ')}` : '';
  return `${color}pending ${queues.totalPendingCount}, resend ${queues.totalResendCount}\x1b[0m${busy}${suffix}`;
}

function formatP2pRuntimeStatus(runtimeStatus: DaemonRuntimeStatus | null): string {
  const p2p = runtimeStatus?.diagnostics?.p2p;
  if (!p2p) return '\x1b[33munknown\x1b[0m';
  const color = p2p.activeCount > 0 || (p2p.discussionWritePendingBytes ?? 0) > 0 ? '\x1b[33m' : '\x1b[32m';
  const write = p2p.discussionWritePendingBytes && p2p.discussionWritePendingBytes > 0
    ? ` · write ${formatBytes(p2p.discussionWritePendingBytes)}`
    : '';
  const runs = p2p.runs.slice(0, 2).map((run) => {
    const elapsed = run.hopElapsedMs !== null && run.hopElapsedMs !== undefined
      ? ` ${formatDurationSeconds(Math.floor(run.hopElapsedMs / 1000))}`
      : '';
    return `${run.id}:${run.status}/${run.activePhase ?? 'n/a'}${elapsed}`;
  });
  const suffix = runs.length > 0 ? ` · ${runs.join(' ')}` : '';
  return `${color}active ${p2p.activeCount}\x1b[0m${write}${suffix}`;
}

function formatStorageStatus(storage: DaemonFilesystemSpace | null): string {
  if (!storage) return '\x1b[33munknown\x1b[0m';
  const color = storage.status === 'critical' ? '\x1b[31m' : storage.status === 'low' ? '\x1b[33m' : '\x1b[32m';
  return `${color}${storage.status}\x1b[0m (${formatBytes(storage.freeBytes)} free, ${storage.usedPercent}% used)`;
}

export interface StaleProcessControlDeps {
  homeDir?: string;
  readLockMetadata?: (metadataPath?: string) => InstanceLockMetadata | null;
  isIdentityCurrent?: (owner: Pick<InstanceLockMetadata, 'pid' | 'startToken'>) => boolean;
  killProcess?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleepMs?: (ms: number) => void;
}

export function getActiveWorktreesMigrationOwner(
  homeDir: string = resolveImcodesHome(),
  deps: Pick<StaleProcessControlDeps, 'readLockMetadata' | 'isIdentityCurrent' | 'killProcess'> = {},
): { pid: number; source: 'instance_lock' | 'migration_lock' } | null {
  const readMeta = deps.readLockMetadata ?? readInstanceLockMetadata;
  const isCurrent = deps.isIdentityCurrent ?? isRecordedProcessIdentityCurrent;
  const owner = readMeta(join(homeDir, 'daemon.lock.json'));
  if (owner && isMigrationLockOwner(owner) && isCurrent(owner)) {
    return { pid: owner.pid, source: 'instance_lock' };
  }

  const migLockPath = join(homeDir, 'worktrees-migration.lock');
  try {
    const info = lstatSync(migLockPath);
    if (info.isFile() && !info.isSymbolicLink()) {
      const parsed = JSON.parse(readFileSync(migLockPath, 'utf8')) as { pid?: unknown };
      const pid = Number(parsed.pid);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        const checkKill = deps.killProcess ?? ((p, sig) => { process.kill(p, sig); });
        try {
          checkKill(pid, 0);
          return { pid, source: 'migration_lock' };
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EPERM') {
            return { pid, source: 'migration_lock' };
          }
        }
      }
    }
  } catch { /* no active migration lock */ }
  return null;
}

export function assertNoActiveWorktreesMigration(
  actionLabel: string,
  homeDir: string = resolveImcodesHome(),
  deps: Pick<StaleProcessControlDeps, 'readLockMetadata' | 'isIdentityCurrent' | 'killProcess'> = {},
): void {
  const active = getActiveWorktreesMigrationOwner(homeDir, deps);
  if (active) {
    throw new Error(
      `Worktrees migration (pid ${active.pid}) holds the daemon lock; cannot ${actionLabel} until migration finishes.`,
    );
  }
}

/** Kill any lingering imcodes daemon processes after launchctl unload.
 *  Uses PID file (~/.imcodes/daemon.pid) for reliable targeting, and refuses to
 *  signal a process while worktrees migration owns the instance lock. */
export function killStaleImcodesProcesses(deps: StaleProcessControlDeps = {}): void {
  const stateHome = deps.homeDir ?? resolveImcodesHome();
  assertNoActiveWorktreesMigration('kill stale daemon processes', stateHome, deps);

  const pidPath = resolve(stateHome, 'daemon.pid');
  let pid: number | null = null;
  try {
    const raw = readFileSync(pidPath, 'utf8').trim();
    pid = parseInt(raw, 10);
    if (!pid || pid <= 0 || pid === process.pid) return;
  } catch { return; /* no PID file — nothing to kill */ }

  const readMeta = deps.readLockMetadata ?? readInstanceLockMetadata;
  const isCurrent = deps.isIdentityCurrent ?? isRecordedProcessIdentityCurrent;
  const owner = readMeta(join(stateHome, 'daemon.lock.json'));
  if (!owner || owner.pid !== pid || isMigrationLockOwner(owner) || !isCurrent(owner)) {
    console.warn(`[imcodes-daemon] refusing PID-only cleanup for ${pid}: exact daemon PID+start identity is unavailable or stale`);
    return;
  }

  const killFn = deps.killProcess ?? ((p: number, sig: NodeJS.Signals | 0) => { process.kill(p, sig); });
  const sleepFn = deps.sleepMs ?? ((ms: number) => { execSync(`sleep ${(ms / 1000).toFixed(2)}`); });

  // Check if process is actually alive
  try { killFn(pid, 0); } catch { return; /* already gone */ }

  try { killFn(pid, 'SIGTERM'); } catch { return; }

  // Wait up to 3s for process to exit
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try { killFn(pid, 0); } catch { return; /* exited */ }
    sleepFn(100);
  }
  // Force kill if still alive
  try { killFn(pid, 'SIGKILL'); } catch { /* already gone */ }
}

export function restartMacosLaunchdService(opts: {
  plistPath: string;
  ignoreUnloadError?: boolean;
  homeDir?: string;
  runCommand?: (command: string, options: { stdio: 'inherit' | 'pipe' }) => void;
  staleDeps?: StaleProcessControlDeps;
}): void {
  const stateHome = opts.homeDir ?? resolveImcodesHome();
  assertNoActiveWorktreesMigration('restart daemon', stateHome, opts.staleDeps);
  const runCmd = opts.runCommand ?? ((cmd, options) => { execSync(cmd, options); });
  if (opts.ignoreUnloadError) {
    try { runCmd(`launchctl unload "${opts.plistPath}" 2>/dev/null`, { stdio: 'pipe' }); } catch { /* ok */ }
  } else {
    runCmd(`launchctl unload "${opts.plistPath}"`, { stdio: 'inherit' });
  }
  killStaleImcodesProcesses({ ...opts.staleDeps, homeDir: stateHome });
  runCmd(`launchctl load "${opts.plistPath}"`, { stdio: 'inherit' });
}

/**
 * macOS: bring the launch agent to the launch target Full Disk Access can reach (node itself, not a script in front of it).
 * The same function the install flow, the upgrade script and a starting daemon use; a plist that already runs node is left as is.
 */
async function ensureMacosLaunchTarget(): Promise<void> {
  if (process.platform !== 'darwin') return;
  const service = resolvePosixDaemonServicePaths();
  if (service.scoped) return;
  const { ensureMacosLaunchAgentTarget } = await import('./util/macos-launch-agent.js');
  const result = ensureMacosLaunchAgentTarget({ plistPath: service.launchAgentPath, mode: MACOS_LAUNCH_MIGRATION_MODE.REGENERATE });
  if (result.changed) console.log('Launch agent now starts Node directly, so a Full Disk Access grant on Node applies to the daemon (see "imcodes doctor").');
}

/** Ensure plist/systemd service uses --foreground. Patches in-place if missing. */
function ensureServiceForeground(): void {
  const platform = process.platform;
  if (platform === 'darwin') {
    const plist = resolvePosixDaemonServicePaths().launchAgentPath;
    if (!existsSync(plist)) return;
    const content = readFileSync(plist, 'utf8');
    if (content.includes('--foreground')) return;
    // Inject --foreground after <string>start</string>
    const patched = content.replace(
      /(<string>start<\/string>)\s*(<\/array>)/,
      '$1\n    <string>--foreground</string>\n  $2',
    );
    if (patched !== content) {
      writeFileSync(plist, patched, 'utf8');
      console.log('Patched plist: added --foreground');
    }
  } else if (platform === 'linux') {
    const result = repairInstalledSystemdServiceUnit({ ensureForeground: true });
    if (result.changed) {
      console.log('Patched systemd service: foreground + OOMPolicy=continue + bounded control-group shutdown authority');
    }
  }
}

export function createProgram(): Command {
const program = new Command()
  .name('imcodes')
  .description('Remote AI coding agent controller')
  .enablePositionalOptions()
  .version(version);

program.exitOverride();

program
  .command('start')
  .description('Start the daemon via system service (launchd/systemd)')
  .option('--foreground', 'Run in foreground (for service managers, not manual use)')
  .action(async (opts: { foreground?: boolean }) => {
    if (!opts.foreground) {
      // Before delegating to service manager, ensure service file has --foreground
      ensureServiceForeground();
    }
    if (opts.foreground) {
      // Acquire single-instance lock before installing global error handlers
      // so duplicate-instance errors propagate cleanly instead of being swallowed.
      const { startup, shutdown, describeDaemonStartupFailure } = await import('./daemon/lifecycle.js');
      try {
        await startup();
      } catch (err) {
        const diagnostic = describeDaemonStartupFailure(err);
        console.error(`[imcodes-daemon] startup failed: ${JSON.stringify(diagnostic)}`);
        logger.error({ err, diagnostic }, 'startup() failed — releasing authority and exiting fail-closed');
        forwardDaemonError('uncaughtException', err);
        await shutdown(1);
        return;
      }
      // Called by launchd/systemd plist/unit — run inline.
      // Global error handlers are registered at the top of this file.
      logger.info('Daemon running. Press Ctrl+C to stop.');
      await new Promise(() => {});
      return;
    }

    // Interactive: delegate to system service to avoid duplicate processes
    const platform = process.platform;
    if (platform === 'darwin') {
      const plist = resolvePosixDaemonServicePaths().launchAgentPath;
      if (!existsSync(plist)) {
        console.error(`No service installed. Run 'imcodes service install' first, or use 'imcodes start --foreground'.`);
        process.exit(1);
      }
      try { execSync(`launchctl unload "${plist}" 2>/dev/null`, { stdio: 'pipe' }); } catch { /* may not be loaded */ }
      execSync(`launchctl load "${plist}"`, { stdio: 'inherit' });
      console.log('Daemon started via launchctl.');
    } else if (platform === 'linux') {
      const userService = existsSync(resolvePosixDaemonServicePaths().systemdUnitPath);
      if (userService) {
        execSync(`systemctl --user start ${resolvePosixDaemonServicePaths().systemdUnitName}`, { stdio: 'inherit' });
      } else {
        console.error(`No user service installed. Run 'imcodes bind' or 'imcodes service install' first, or use 'imcodes start --foreground'.`);
        process.exit(1);
      }
      console.log('Daemon started via systemd.');
    } else {
      // Fallback: run inline
      const { startup: startupInline } = await import('./daemon/lifecycle.js');
      await startupInline();
      logger.info('Daemon running. Press Ctrl+C to stop.');
      await new Promise(() => {});
    }
  });

program
  .command('stop')
  .description('Stop the daemon gracefully')
  .action(async () => {
    // `imcodes stop` is normally a separate CLI process, not the process that
    // acquired daemon.sock. Calling lifecycle.shutdown() here used to flush
    // this process's never-loaded empty session store over the live daemon.
    // Delegate to the service manager; a foreground invocation without an
    // installed service simply exits without touching sessions.json.
    try {
      assertNoActiveWorktreesMigration('stop daemon');
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    const platform = process.platform;
    if (platform === 'darwin') {
      const plist = resolvePosixDaemonServicePaths().launchAgentPath;
      if (existsSync(plist)) {
        execSync(`launchctl unload "${plist}"`, { stdio: 'inherit' });
        return;
      }
    } else if (platform === 'linux') {
      const userService = resolvePosixDaemonServicePaths().systemdUnitPath;
      if (existsSync(userService)) {
        execSync(`systemctl --user stop ${resolvePosixDaemonServicePaths().systemdUnitName}`, { stdio: 'inherit' });
        return;
      }
    }
    console.log('No installed daemon service found; nothing to stop.');
  });

program
  .command('project')
  .description('Manage projects')
  .addCommand(
    new Command('start')
      .description('Start brain + workers for a project')
      .argument('<name>', 'Project name')
      .argument('<dir>', 'Project directory')
      .option('--brain <type>', 'Brain agent type', 'claude-code')
      .option('--workers <types>', 'Comma-separated worker types', 'claude-code')
      .action(async (name: string, dir: string, opts: { brain: string; workers: string }) => {
        const workerTypes = opts.workers.split(',').map((t) => t.trim()) as ('claude-code' | 'codex' | 'opencode')[];
        const { loadStore } = await import('./store/session-store.js');
        await loadStore();
        const { startProject } = await import('./agent/session-manager.js');
        await startProject({ name, dir, brainType: opts.brain as 'claude-code' | 'codex' | 'opencode', workerTypes });
        console.log(`Started project ${name}: brain + ${workerTypes.length} worker(s)`);
      }),
  )
  .addCommand(
    new Command('stop')
      .description('Stop all sessions for a project')
      .argument('<name>', 'Project name')
      .action(async (name: string) => {
        const { loadStore } = await import('./store/session-store.js');
        await loadStore();
        const { stopProject } = await import('./agent/session-manager.js');
        await stopProject(name);
        console.log(`Stopped project ${name}`);
      }),
  );

program
  .command('status')
  .description('Show daemon status and all active sessions')
  .option('--project <name>', 'Filter by project')
  .option('--json', 'Output as JSON')
  .action(async (opts: { project?: string; json?: boolean }) => {
    const { loadCredentials } = await import('./bind/bind-flow.js');
    const { listSessions: tmuxList } = await import('./agent/tmux.js');
    const { loadStore, listSessions } = await import('./store/session-store.js');

    await loadStore();
    const sessions = listSessions(opts.project);
    const creds = await loadCredentials();
    let liveSet = new Set<string>();
    try {
      const liveTmux = await tmuxList();
      liveSet = new Set(liveTmux);
    } catch { /* tmux/wezterm not available — skip live check */ }

    // Check daemon process status
    let daemonPid: string | null = null;
    let daemonRunning = false;
    const pidFile = join(resolveImcodesHome(), 'daemon.pid');
    try {
      const storedPid = readFileSync(pidFile, 'utf8').trim();
      if (storedPid) {
        daemonPid = storedPid;
        // `kill(pid, 0)` succeeds for a zombie, so it reported a reaped daemon as
        // running. The shared probe only reports `reclaimable` on positive proof
        // (absent, or a Z/X/x state), and `unknown` still displays as running so
        // the Windows cross-security-context case keeps its previous behaviour.
        daemonRunning = daemonProcessAppearsRunning(Number.parseInt(storedPid, 10));
      }
    } catch { /* no PID file */ }
    // Fallback: systemd (Linux only)
    if (!daemonRunning && process.platform === 'linux') {
      try {
        const out = execSync(`systemctl --user show ${resolvePosixDaemonServicePaths().systemdUnitName} --property=MainPID --value 2>/dev/null`, { encoding: 'utf8' }).trim();
        // systemd keeps reporting a non-zero MainPID while the unit is falsely
        // active with a zombie main process, so the PID alone proves nothing.
        if (out && out !== '0' && daemonProcessAppearsRunning(Number.parseInt(out, 10))) {
          daemonPid = out;
          daemonRunning = true;
        }
      } catch { /* not using systemd */ }
    }
    const daemonPidNumber = daemonPid ? parseInt(daemonPid, 10) : NaN;

    // Live-state overlay: sessions.json is a multi-writer read-modify-write
    // file whose `state` can be resurrected stale (a slow spread-writer can
    // bring back 'running' minutes after the runtime settled idle). When the
    // daemon is running, ask it for the authoritative live transport states
    // and overlay them; fall back to the persisted records when the daemon is
    // stopped or the hook does not answer in time.
    if (daemonRunning) {
      try {
        const port = await resolveLiveHookPort();
        if (port) {
          const live = await Promise.race([
            postToHookServer(port, '/sessions/live', {}),
            new Promise<never>((_, reject) => {
              const t = setTimeout(() => reject(new Error('sessions/live timeout')), 1500);
              t.unref?.();
            }),
          ]) as { ok?: boolean; sessions?: Array<{ name?: string; state?: string; live?: boolean }> };
          if (live?.ok && Array.isArray(live.sessions)) {
            const liveStates = new Map<string, string>();
            for (const entry of live.sessions) {
              if (entry && typeof entry.name === 'string' && entry.live === true && typeof entry.state === 'string') {
                liveStates.set(entry.name, entry.state);
              }
            }
            for (const s of sessions) {
              const liveState = liveStates.get(s.name);
              if (liveState) s.state = liveState as typeof s.state;
            }
          }
        }
      } catch { /* hook unreachable — persisted records remain the fallback */ }
    }

    const daemonUptimeSeconds = daemonRunning && Number.isSafeInteger(daemonPidNumber)
      ? readProcessUptimeSeconds(daemonPidNumber) ?? readPersistedDaemonUptimeSeconds(daemonPidNumber)
      : null;
    const daemonRestartCount = readDaemonRestartCount();
    const runtimeStatus = readDaemonRuntimeStatus();
    const currentRuntimeStatus = daemonRunning && Number.isSafeInteger(daemonPidNumber) && runtimeStatus?.pid === daemonPidNumber
      ? runtimeStatus
      : null;
    const linkFreshness = getDaemonServerLinkFreshness(currentRuntimeStatus);
    const storageStatus = readDaemonFilesystemSpace();
    const daemonResources = currentRuntimeStatus?.resources ?? null;
    // RSS read live from the OS at view time (accurate now, not as-of last write).
    const daemonRssBytes = daemonRunning && Number.isSafeInteger(daemonPidNumber)
      ? readProcessRssBytes(daemonPidNumber)
      : null;
    const systemResources = collectSystemResources();

    if (opts.json) {
      console.log(JSON.stringify({
        daemon: {
          version,
          running: daemonRunning,
          pid: daemonPid,
          uptimeSeconds: daemonUptimeSeconds,
          restartCount: daemonRestartCount,
          link: currentRuntimeStatus?.serverLink
            ? {
              ...currentRuntimeStatus.serverLink,
              health: linkFreshness.status,
              fresh: linkFreshness.fresh,
              staleMs: linkFreshness.staleMs,
              lastProofAt: linkFreshness.lastProofAt,
            }
            : null,
          storage: storageStatus,
          memory: {
            heap: daemonResources
              ? {
                usedBytes: daemonResources.heapUsedBytes,
                totalBytes: daemonResources.heapTotalBytes,
                externalBytes: daemonResources.externalBytes,
                arrayBuffersBytes: daemonResources.arrayBuffersBytes,
                capturedAt: daemonResources.capturedAt,
              }
              : null,
            rssBytes: daemonRssBytes ?? daemonResources?.rssBytes ?? null,
            rssLive: daemonRssBytes !== null,
          },
          system: systemResources,
          diagnostics: currentRuntimeStatus?.diagnostics ?? null,
          server: creds ? { url: creds.workerUrl, serverId: creds.serverId } : null,
        },
        sessions: sessions.map((s) => ({ ...s, tmuxAlive: liveSet.has(s.name) })),
      }, null, 2));
      return;
    }

    // Daemon info
    console.log(`\x1b[1mIM.codes Daemon v${version}\x1b[0m`);
    const statusDetails = [
      ...(daemonRunning && daemonPid ? [`pid ${daemonPid}`] : []),
      ...(daemonUptimeSeconds !== null ? [`uptime ${formatDurationSeconds(daemonUptimeSeconds)}`] : []),
      ...(daemonRestartCount !== null ? [`restarts ${daemonRestartCount}`] : []),
    ];
    const detailSuffix = statusDetails.length > 0 ? ` (${statusDetails.join(', ')})` : '';
    console.log(`  Status:  ${daemonRunning ? `\x1b[32mrunning\x1b[0m${detailSuffix}` : `\x1b[31mstopped\x1b[0m${detailSuffix}`}`);
    console.log(`  Link:    ${daemonRunning ? formatDaemonLinkStatus(currentRuntimeStatus, linkFreshness) : '\x1b[31mstopped\x1b[0m'}`);
    console.log(`  Storage: ${formatStorageStatus(storageStatus)}`);
    if (daemonRunning) {
      console.log(`  Memory:  ${formatDaemonMemory(daemonResources, daemonRssBytes)}`);
    }
    console.log(`  Queues:  ${daemonRunning ? formatTransportQueueStatus(currentRuntimeStatus) : '\x1b[31mstopped\x1b[0m'}`);
    console.log(`  P2P:     ${daemonRunning ? formatP2pRuntimeStatus(currentRuntimeStatus) : '\x1b[31mstopped\x1b[0m'}`);
    console.log(`  System:  ${formatSystemResources(systemResources)}`);
    if (creds) {
      console.log(`  Server:  ${creds.workerUrl}`);
      console.log(`  ID:      ${creds.serverId}`);
    } else {
      console.log(`  Server:  \x1b[33mnot bound\x1b[0m (run \`imcodes bind <url>\`)`);
    }
    console.log();

    if (sessions.length === 0) {
      console.log('No sessions found.');
      return;
    }

    // Group by project
    const byProject = new Map<string, typeof sessions>();
    for (const s of sessions) {
      const key = s.name.startsWith('deck_sub_') ? '(sub-sessions)' : s.projectName;
      if (!byProject.has(key)) byProject.set(key, []);
      byProject.get(key)!.push(s);
    }

    for (const [project, group] of byProject) {
      console.log(`\x1b[1m${project}\x1b[0m`);
      for (const s of group) {
        const alive = liveSet.has(s.name);
        const stateColor = s.state === 'running' || s.state === 'idle' ? (alive ? '\x1b[32m' : '\x1b[33m') : s.state === 'error' ? '\x1b[31m' : '\x1b[90m';
        const tmuxTag = alive ? '' : ' \x1b[33m(no tmux)\x1b[0m';
        const ver = s.agentVersion ? ` ${s.agentVersion}` : '';
        const parent = s.parentSession ? ` \x1b[90m← ${s.parentSession}\x1b[0m` : '';
        const restarts = s.restarts > 0 ? ` \x1b[33mrestarts=${s.restarts}\x1b[0m` : '';
        console.log(`  ${s.name.padEnd(35)} ${s.agentType.padEnd(12)}${ver.padEnd(10)} ${stateColor}${s.state}\x1b[0m${tmuxTag}${restarts}${parent}`);
      }
      console.log();
    }
  });

program
  .command('send')
  .description('Send a message to a session (via hook server IPC; an ordinary send falls back to direct tmux when the hook is unavailable, --command never does)')
  .argument('[target]', 'Target: label, session name, or project:role')
  .argument('[message...]', 'Message text')
  .option('--files <paths>', 'Comma-separated file paths to include')
  .option('--all', 'Broadcast to all sibling sessions')
  .option('--type <agentType>', 'Target by agent type instead of label')
  .option('--list', 'List available sibling sessions')
  .option('--reply', 'Route the target response back automatically; no polling needed')
  .option('--no-reply', 'Disable automatic reply instruction (default)')
  .option('--command', 'Command mode: deliver exactly the given text (trimmed) with no sender line, context, files, reply instruction or task/pair binding. Not combinable with --reply or --files. `/stop` stops the target. Command mode uses the daemon hook only: it never falls back to direct tmux input, and fails non-zero if the hook cannot be used.')
  .option(`${SEND_CALLBACK_CLI_FLAGS.URL} <url>`, 'Register an async HTTP(S) webhook POST callback with the final reply (external callers/scripts; distinct from --reply). Uses the daemon hook only and never falls back to direct tmux.')
  .option(`${SEND_CALLBACK_CLI_FLAGS.META} <json>`, 'Arbitrary JSON object echoed in --callback webhook payload and/or shown with --callback-doc')
  .option(`${SEND_CALLBACK_CLI_FLAGS.DOC} <text-or-file>`, 'Inline callback instructions/API contract or local UTF-8 file path (@path forces strict file read; max 16KB). Standalone or combined with --callback.')
  .option(`${SEND_CALLBACK_CLI_FLAGS.HEADER} <name:value>`, 'Custom HTTP header for --callback POST (repeatable, max 8)', (val: string, prev: string[] = []) => [...prev, val], [])
  .option(`${SEND_CALLBACK_CLI_FLAGS.TIMEOUT} <seconds>`, `Timeout in seconds waiting for callback reply (${SEND_CALLBACK_LIMITS.MIN_TIMEOUT_SEC}-${SEND_CALLBACK_LIMITS.MAX_TIMEOUT_SEC}, default ${SEND_CALLBACK_LIMITS.DEFAULT_TIMEOUT_SEC})`)
  .option('--force', 'Allow sending to an exact active session outside your project (use only with a sufficient reason)')
  .action(async (target: string | undefined, messageParts: string[] | undefined, opts: { files?: string; all?: boolean; type?: string; list?: boolean; reply?: boolean; command?: boolean; callback?: string; callbackMeta?: string; callbackDoc?: string; callbackHeader?: string[]; callbackTimeout?: string; force?: boolean }) => {
    const { detectSenderSession } = await import('./util/detect-session.js');

    // ── --list mode: show available siblings ───────────────────────────────
    if (opts.list) {
      // Try hook server first, fall back to session store
      const hookPort = await resolveLiveHookPort();
      if (hookPort) {
        try {
          const res = await postToHookServer(hookPort, '/list', {
            from: await detectSenderSession().catch(() => ''),
          });
          if (res.ok && Array.isArray(res.sessions)) {
            if (res.sessions.length === 0) {
              console.log('No sibling sessions found.');
            } else {
              for (const s of res.sessions as Array<{ name: string; label?: string; agentType: string; state: string }>) {
                const label = s.label ? ` (${s.label})` : '';
                console.log(`  ${s.name.padEnd(35)} ${s.agentType.padEnd(14)} ${s.state}${label}`);
              }
            }
            return;
          }
        } catch {
          // Hook server unavailable — fall back to direct store read
        }
      }

      // Direct store fallback
      const { loadStore, listSessions } = await import('./store/session-store.js');
      await loadStore();
      let from: string | undefined;
      try { from = await detectSenderSession(); } catch { /* unknown sender */ }
      const allSessions = listSessions();
      const sender = from ? allSessions.find((s) => s.name === from) : undefined;
      const siblings = sender
        ? allSessions.filter((s) => s.parentSession === sender.parentSession && s.name !== sender.name)
        : allSessions;

      if (siblings.length === 0) {
        console.log('No sibling sessions found.');
        return;
      }
      for (const s of siblings) {
        const label = s.label ? ` (${s.label})` : '';
        console.log(`  ${s.name.padEnd(35)} ${s.agentType.padEnd(14)} ${s.state}${label}`);
      }
      return;
    }

    // ── Send mode ──────────────────────────────────────────────────────────

    // When --all or --type is used, target positional arg is not a target but part of the message.
    // Reassemble: "imcodes send --all hello world" → target="hello", messageParts=["world"]
    let message: string;
    let resolvedTarget: string | undefined;
    if (opts.all || opts.type) {
      // No target needed — all positional args form the message
      const parts = [target, ...(messageParts ?? [])].filter(Boolean);
      message = parts.join(' ');
      resolvedTarget = undefined;
    } else {
      if (!target) {
        console.error('Error: target is required unless --all or --type is specified.');
        process.exit(1);
      }
      resolvedTarget = target;
      message = messageParts?.join(' ') ?? '';
    }

    if (!message) {
      console.error('Error: message is required.');
      process.exit(1);
    }
    if (opts.force && (opts.all || opts.type)) {
      console.error('Error: --force requires an exact target session and cannot be combined with --all or --type.');
      process.exit(1);
    }

    // Parse --files into array
    const files = opts.files ? opts.files.split(',').map((f) => f.trim()).filter(Boolean) : undefined;

    // Command mode: one shared validator (shared/send-command-mode.ts), the same
    // rules the daemon enforces. A command has no files, no reply channel and no
    // wrapper, and goes to its own hook path so an older daemon refuses it.
    if (opts.command) {
      const hasAnyCallbackFlag = opts.callback !== undefined
        || opts.callbackDoc !== undefined
        || opts.callbackMeta !== undefined
        || (opts.callbackHeader?.length ?? 0) > 0
        || opts.callbackTimeout !== undefined;
      const invalid = validateSendCommandRequest({ message, reply: opts.reply, files, callback: hasAnyCallbackFlag ? true : undefined });
      if (invalid) {
        console.error(`Error: ${invalid}`);
        process.exit(1);
      }
      message = sendCommandText(message);
      // Hook only: command mode has no direct-tmux fallback, whatever goes wrong.
      await runSendCommand({
        hookPort: await resolveLiveHookPort(),
        from: async () => (await detectSenderSession().catch(() => '')) || IMCODES_EXTERNAL_CLI_SENDER,
        message,
        all: opts.all,
        type: opts.type,
        target: resolvedTarget,
        force: opts.force,
      });
      return;
    }

    // Dual-mode external callback (`--callback` webhook + `--callback-meta` +
    // standalone or combined `--callback-doc`): strict validation + dedicated hook path
    // so older daemons fail closed with HTTP 404.
    const rawCallbackHeaders = opts.callbackHeader ?? [];
    if (opts.callback === undefined && rawCallbackHeaders.length > 0) {
      console.error(`Error: ${SEND_CALLBACK_ERRORS.HEADER_WITHOUT_URL}`);
      process.exit(1);
    }
    if (opts.callback === undefined && opts.callbackTimeout !== undefined) {
      console.error(`Error: ${SEND_CALLBACK_ERRORS.TIMEOUT_WITHOUT_URL}`);
      process.exit(1);
    }
    if (opts.callback === undefined && opts.callbackDoc === undefined && opts.callbackMeta !== undefined) {
      console.error(`Error: ${SEND_CALLBACK_ERRORS.META_WITHOUT_TARGET}`);
      process.exit(1);
    }
    if (opts.callback !== undefined || opts.callbackDoc !== undefined) {
      const parsedHeaders: Record<string, string> = {};
      for (const raw of rawCallbackHeaders) {
        const parsed = parseCallbackHeaderEntry(raw);
        if (!parsed.ok) {
          console.error(`Error: ${parsed.error}`);
          process.exit(1);
        }
        parsedHeaders[parsed.name] = parsed.value;
      }
      let parsedMeta: Record<string, unknown> | undefined;
      if (opts.callbackMeta !== undefined) {
        const metaRes = parseCallbackMetaJson(opts.callbackMeta);
        if (!metaRes.ok) {
          console.error(`Error: ${metaRes.error}`);
          process.exit(1);
        }
        parsedMeta = metaRes.meta;
      }
      let resolvedDoc: string | undefined;
      if (opts.callbackDoc !== undefined) {
        const docRes = resolveCallbackDocInput(opts.callbackDoc);
        if (!docRes.ok) {
          console.error(`Error: ${docRes.error}`);
          process.exit(1);
        }
        resolvedDoc = docRes.doc;
      }
      let timeoutSec: number | undefined;
      if (opts.callbackTimeout !== undefined) {
        if (!/^\d+$/.test(opts.callbackTimeout.trim())) {
          console.error(`Error: ${SEND_CALLBACK_ERRORS.INVALID_TIMEOUT}`);
          process.exit(1);
        }
        timeoutSec = Number.parseInt(opts.callbackTimeout.trim(), 10);
      }
      const callbackConfig: SendCallbackConfig = {
        ...(opts.callback !== undefined ? { url: opts.callback } : {}),
        ...(parsedMeta !== undefined ? { meta: parsedMeta } : {}),
        ...(resolvedDoc !== undefined ? { doc: resolvedDoc } : {}),
        ...(Object.keys(parsedHeaders).length > 0 ? { headers: parsedHeaders } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      };
      const invalidCb = validateSendCallbackRequest({
        callback: callbackConfig,
        reply: opts.reply,
        command: opts.command,
        message,
      });
      if (invalidCb) {
        console.error(`Error: ${invalidCb}`);
        process.exit(1);
      }
      const cbTo = opts.all ? '*' : opts.type ?? resolvedTarget!;
      await runSendCallback({
        hookPort: await resolveLiveHookPort(),
        from: async () => (await detectSenderSession().catch(() => '')) || IMCODES_EXTERNAL_CLI_SENDER,
        to: cbTo,
        message,
        ...(files ? { files } : {}),
        ...(opts.force ? { force: true } : {}),
        callback: callbackConfig,
      });
      return;
    }
    const sendPath = '/send';

    // Try hook server IPC first (preferred — daemon handles target resolution, queuing, etc.)
    const hookPort = await resolveLiveHookPort();
    if (!hookPort && opts.force) {
      console.error('Error: --force requires a running daemon hook server; refusing direct tmux fallback.');
      process.exit(1);
    }
    if (hookPort) {
      const detectedFrom = await detectSenderSession().catch(() => '');
      const from = detectedFrom || IMCODES_EXTERNAL_CLI_SENDER;

      if (opts.reply && !detectedFrom) {
        console.error('Error: --reply requires a managed sender session. Set IMCODES_SESSION to the session that should receive the reply, or omit --reply.');
        process.exit(1);
      }

      let res: Record<string, unknown> | null = null;
      try {
        if (opts.all) {
          // Broadcast mode
          res = await postToHookServer(hookPort, sendPath, {
            from,
            to: '*',
            message,
            ...(files ? { files } : {}),
            ...(opts.reply ? { reply: true } : {}),
            depth: 0,
          });
        } else if (opts.type) {
          // Target by agent type
          res = await postToHookServer(hookPort, sendPath, {
            from,
            to: opts.type,
            message,
            ...(files ? { files } : {}),
            ...(opts.reply ? { reply: true } : {}),
            depth: 0,
          });
        } else {
          // Standard target (label or session name)
          res = await postToHookServer(hookPort, sendPath, {
            from,
            to: resolvedTarget!,
            message,
            ...(files ? { files } : {}),
            ...(opts.reply ? { reply: true } : {}),
            ...(opts.force ? { force: true } : {}),
            depth: 0,
          });
        }
      } catch (err) {
        if (opts.force) {
          console.error(`Error: daemon hook request failed (${err instanceof Error ? err.message : String(err)}); refusing direct tmux fallback for --force.`);
          process.exit(1);
        }
        // Hook server unavailable — fall back to direct tmux send
        logger.debug({ err }, 'Hook server unavailable, falling back to direct send');
      }
      if (res) {
        printSendResult(res);
        return;
      }
      if (opts.force) {
        console.error('Error: daemon hook returned no response; refusing direct tmux fallback for --force.');
        process.exit(1);
      }
    }

    // Fallback: direct tmux sendKeys (original behavior for backward compat)
    console.warn('Warning: hook server unavailable — using direct send (no --files, --all, --type, queue, or label resolution).');
    if (opts.reply) {
      console.error('Error: --reply requires the daemon hook server; refusing an uncorrelated direct send.');
      process.exit(1);
    }
    if (!resolvedTarget) {
      console.error('Error: target is required for direct send (hook server not available).');
      process.exit(1);
    }
    // Support shorthand "project:role"
    const { sessionName } = await import('./agent/session-manager.js');
    const name = resolvedTarget.includes(':')
      ? sessionName(resolvedTarget.split(':')[0], resolvedTarget.split(':')[1] as 'brain' | `w${number}`)
      : resolvedTarget;
    const { sendKeys } = await import('./agent/tmux.js');
    await sendKeys(name, message);
    printDirectSendResult(name);
  });


program
  .command('audit-reply')
  .description('Append a structured peer-audit receipt to the running daemon (no terminal fallback)')
  .requiredOption('--task-id <id>', 'Exact supervision task id')
  .requiredOption('--assignment-id <id>', 'Exact auditor assignment id')
  .requiredOption('--attempt-id <id>', 'Opaque peer-audit attempt id')
  .requiredOption('--revision <revision>', 'Exact audited revision')
  .requiredOption('--receipt-kind <kind>', 'progress or final')
  .option('--verdict <verdict>', 'PASS or REWORK; required for final receipts')
  .requiredOption('--findings-file <path>', 'UTF-8 findings file')
  .requiredOption('--validations-file <path>', 'JSON array of validation summary items')
  .action(async (opts: {
    taskId: string;
    assignmentId: string;
    attemptId: string;
    revision: string;
    receiptKind: string;
    verdict?: string;
    findingsFile: string;
    validationsFile: string;
  }) => {
    await runAuditReplyCommand(opts);
    console.log('Peer audit reply accepted.');
  });

program
  .command('bind')
  .description('Bind this machine to IM.codes')
  .argument('<url>', 'Bind URL from the IM.codes dashboard (https://app.im.codes/bind/<api-key>)')
  .argument('[device-name]', 'Friendly name for this device (default: hostname)')
  .option('--force', 'Re-bind even if already bound (replaces existing server entry)')
  .option('--skip-controlled-node', 'Skip automatic local controlled-node setup during bind')
  .option('--no-controlled-node', 'Skip automatic local controlled-node setup during bind')
  .option('--with-remote-desktop', 'Install optional remote desktop support on Linux alongside controlled node')
  .action(async (
    url: string,
    deviceName?: string,
    opts?: {
      force?: boolean;
      skipControlledNode?: boolean;
      controlledNode?: boolean;
      withRemoteDesktop?: boolean;
    },
  ) => {
    await bindFlow(url, deviceName, {
      force: opts?.force,
      skipControlledNode: Boolean(opts?.skipControlledNode || opts?.controlledNode === false),
      withRemoteDesktop: Boolean(opts?.withRemoteDesktop),
    });
  });

program
  .command('port-forward')
  .description('Manage port-forward tunnels (open | list | close) and Ed25519 identity/trusted peers (identity | trust)')
  .helpOption(false)
  .passThroughOptions()
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .argument('[args...]', 'Subcommand: open | list | close | identity | trust add|remove|list')
  .action(async (args: string[] = [], _opts: Record<string, unknown>, cmd: Command) => {
    const { runFullPortForwardCli } = await import('./cli/port-forward.js');
    const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
    let forwarded = args;
    if (Array.isArray(rawArgs)) {
      const idx = rawArgs.indexOf('port-forward');
      if (idx >= 0) {
        forwarded = rawArgs.slice(idx + 1);
      }
    }
    const result = await runFullPortForwardCli(forwarded);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.exitCode;
  });

program
  .command('setup')
  .description('Deploy IM.codes server + daemon on this machine (Docker required)')
  .option('--domain <domain>', 'Domain name for HTTPS (e.g. imc.example.com; auto-detected from .env when running --onlyoffice)')
  .option('--force', 'Overwrite existing setup')
  .option('--onlyoffice', 'Enable ONLYOFFICE Document Server (default on fresh install, or add non-destructively to an existing deployment)')
  .option('--no-onlyoffice', 'Disable ONLYOFFICE Document Server')
  .option('--turn', 'Enable an authenticated coturn relay for WebRTC file transfer')
  .option('--no-turn', 'Disable a previously configured TURN relay')
  .option('--turn-host <host>', 'Separate DNS-only TURN hostname (default: turn.<domain>; never orange-cloud proxied)')
  .option('--turn-port <port>', 'TURN UDP/TCP listener port (default: 3479)')
  .option('--turn-external-ip <ipv4>', 'Public IPv4 advertised by coturn')
  .option(
    '--turn-relay-capacity <allocations>',
    'Maximum concurrent TURN relay allocations, not users (1-30000, default: 100)',
  )
  .option('--turn-relay-min-port <port>', 'First TURN relay UDP port (explicit override; needs --turn-relay-max-port)')
  .option('--turn-relay-max-port <port>', 'Last TURN relay UDP port (explicit override; needs --turn-relay-min-port)')
  .option('--turn-dns-only', 'Confirm the TURN hostname is not proxied by Cloudflare or another HTTP proxy')
  .action(async (opts: {
    domain?: string;
    force?: boolean;
    onlyoffice?: boolean;
    turn?: boolean;
    turnHost?: string;
    turnPort?: string;
    turnExternalIp?: string;
    turnRelayCapacity?: string;
    turnRelayMinPort?: string;
    turnRelayMaxPort?: string;
    turnDnsOnly?: boolean;
  }, cmd: Command) => {
    const { setupFlow, recoverDomainFromEnv } = await import('./setup/setup-flow.js');
    const onlyofficeSource = cmd.getOptionValueSource('onlyoffice');
    const onlyoffice = onlyofficeSource === 'cli' ? opts.onlyoffice : undefined;
    const turnSource = cmd.getOptionValueSource('turn');
    const turn = turnSource === 'cli' ? opts.turn : undefined;
    const resolvedDomain = opts.domain?.trim() || (onlyoffice === true ? recoverDomainFromEnv(process.cwd()) : undefined);
    if (!resolvedDomain) {
      console.error("error: required option '--domain <domain>' not specified (or run 'imcodes setup --onlyoffice' in a directory with an existing .env containing DOMAIN)");
      process.exit(1);
    }
    await setupFlow(resolvedDomain, {
      force: opts.force,
      onlyoffice,
      turn,
      turnHost: opts.turnHost,
      turnPort: opts.turnPort,
      turnExternalIp: opts.turnExternalIp,
      turnRelayCapacity: opts.turnRelayCapacity,
      turnRelayMinPort: opts.turnRelayMinPort,
      turnRelayMaxPort: opts.turnRelayMaxPort,
      turnDnsOnly: opts.turnDnsOnly,
    });
  });

program
  .command('service')
  .description('Manage the imcodes system service')
  .addCommand(
    new Command('restart')
      .description('Rebuild and restart the imcodes daemon service')
      .option('--no-build', 'Skip rebuild step')
      .action(async (opts: { build: boolean }) => {
        ensureServiceForeground();
        const projectRoot = PROJECT_ROOT;

        if (opts.build) {
          console.log('Building...');
          try {
            execSync('npm run build', { cwd: projectRoot, stdio: 'inherit' });
          } catch {
            console.error('Build failed, aborting restart.');
            process.exit(1);
          }
        }

        const platform = process.platform;

        if (platform === 'darwin') {
          const plist = resolvePosixDaemonServicePaths().launchAgentPath;
          if (!existsSync(plist)) {
            console.error(`Plist not found: ${plist}`);
            process.exit(1);
          }
          console.log('Restarting via launchctl...');
          restartMacosLaunchdService({ plistPath: plist });
          console.log('Done.');
        } else if (platform === 'linux') {
          const userService = resolvePosixDaemonServicePaths().systemdUnitPath;
          const isUserService = existsSync(userService);
          console.log('Restarting via systemd...');
          if (isUserService) {
            execSync(`systemctl --user daemon-reload && systemctl --user restart ${resolvePosixDaemonServicePaths().systemdUnitName}`, { stdio: 'inherit' });
          } else {
            console.error('No user service found. Run "imcodes bind" to install.');
            process.exit(1);
          }
          console.log('Done.');
        } else {
          console.error(`Unsupported platform: ${platform}`);
          process.exit(1);
        }
      }),
  );

program
  .command('upgrade')
  .description('Upgrade imcodes and restart the daemon (defaults to the bound server version for packaged installs)')
  // Positional version, NOT a `--version` flag: commander reserves `--version`
  // for the program-level `.version()` (top of file), so a subcommand
  // `--version <ver>` is shadowed — `imcodes upgrade --version X` just prints
  // the running version and exits without upgrading. A positional argument
  // sidesteps that entirely. Accepts a full version or a dist-tag (latest|dev).
  .argument('[version]', 'Version or dist-tag to install (e.g. 2026.5.2477-dev.2586, latest, dev); overrides --channel')
  .option('--channel <channel>', 'Override the target with latest (stable) or dev. Unbound installs default to their current channel.')
  .action(async (versionArg: string | undefined, opts: { channel?: string }) => {
    const platform = process.platform;
    const {
      inspectDaemonRuntimeMode,
      resolveLegacyNpmCliFallback,
      upgradeBundledDaemonRuntime,
    } = await import('./daemon/daemon-runtime-upgrade.js');
    const { isPathInsideGitCheckout } = await import('./node/desktop-installer-probe.js');
    const runtimeMode = inspectDaemonRuntimeMode({ entryScriptPath: process.argv[1] });
    const selfPath = realpathSync(process.argv[1]);
    const isGlobal = selfPath.includes('node_modules');
    const isPackaged = runtimeMode.mode === 'bundled' || (runtimeMode.mode !== 'dev_exempt' && isGlobal);

    let pkgTag: string;
    let channelLabel: string;
    if (versionArg) {
      pkgTag = versionArg;
      channelLabel = `pinned ${versionArg}`;
    } else if (opts.channel) {
      const channel = asReleaseChannel(opts.channel.toLowerCase());
      if (!channel) {
        console.error(`Invalid --channel '${opts.channel}' (use: latest | dev)`);
        process.exit(1);
      }
      pkgTag = channel;
      channelLabel = `${channel} channel (requested)`;
    } else {
      const credentials = isPackaged ? await loadCredentials() : null;
      if (credentials) {
        const { resolveBoundServerUpgradeVersion } = await import('./cli/upgrade-server-version.js');
        pkgTag = await resolveBoundServerUpgradeVersion(credentials.workerUrl, version).catch((error: Error) => {
          console.error(error.message);
          process.exit(1);
        });
        channelLabel = 'bound server version';
      } else {
        pkgTag = getReleaseChannel(version);
        channelLabel = `${pkgTag} channel (auto-detected from v${version})`;
      }
    }
    const pkg = `imcodes@${pkgTag}`;
    // Dist-tags follow their channel. A concrete version stays pinned through R2 and npm fallback.
    const targetVersion = /^\d/.test(pkgTag) ? pkgTag : DAEMON_UPGRADE_TARGET_LATEST;

    // Resolve the npm registry the installer recorded for this machine
    // (~/.imcodes/install.json), so a manual upgrade in a restricted-network
    // region resolves through the same mirror the daemon's auto-upgrade uses.
    let registry: string | null = null;
    try {
      const raw = readFileSync(join(imcodesStateDir(), INSTALLER_CONFIG_BASENAME), 'utf8');
      registry = normalizeRegistryBase((JSON.parse(raw) as { npmRegistry?: unknown }).npmRegistry);
    } catch { /* no install.json — use npm's ambient/default registry */ }

    let fallbackNodeBin: string | undefined;
    let fallbackPrefixDir: string | undefined;

    if (runtimeMode.mode === 'bundled') {
      console.log(`Checking bundled daemon-runtime upgrade (target: ${targetVersion})...`);
      const res = await upgradeBundledDaemonRuntime({
        currentVersion: version,
        targetVersion,
        entryScriptPath: process.argv[1],
        allowLegacyCliFallback: true,
        detachedHandoff: true,
      });
      if (res.status === 'upgraded' || res.status === 'handoff_uncertain') {
        if (res.status === 'handoff_uncertain') {
          console.error(res.message);
        }
        if (res.detachedScriptDir) {
          const { followDetachedDaemonRuntimeSwitch } = await import('./cli/upgrade-detached.js');
          const exitCode = await followDetachedDaemonRuntimeSwitch({
            scriptDir: res.detachedScriptDir,
            targetVersion: res.targetVersion,
            runtimeRoot: res.runtimeRoot,
            writableRootKind: res.writableRootKind,
            ...(res.status === 'handoff_uncertain' ? { handoffUncertain: true } : {}),
          });
          process.exit(exitCode);
        }
        console.log(`Upgraded daemon-runtime to v${res.targetVersion} (${res.writableRootKind}: ${res.runtimeRoot})`);
        process.exit(0);
      }
      if (res.status === 'up_to_date') {
        console.log(`Already at daemon-runtime v${res.currentVersion}.`);
        process.exit(0);
      }
      if (res.status === 'blocked') {
        console.error(res.message);
        process.exit(1);
      }
      if (res.status === 'rolled_back') {
        console.error(`daemon-runtime upgrade failed health check (${res.reason}); rolled back to previous version.`);
        process.exit(1);
      }
      const fallback = resolveLegacyNpmCliFallback({
        platform,
        env: process.env,
        execPath: process.execPath,
        userHome: homedir(),
        stateDir: imcodesStateDir(),
      });
      if (!fallback.eligible) {
        console.error(`Bundled daemon-runtime upgrade unavailable (${res.reason}) and legacy CLI fallback blocked (${fallback.reason}): ${fallback.message}`);
        process.exit(1);
      }
      fallbackNodeBin = fallback.nodeBin;
      fallbackPrefixDir = fallback.prefixDir;
      console.log(`Bundled daemon-runtime feed unavailable (${res.reason}); falling back to legacy CLI upgrade (${fallback.prefixDir})...`);
    }

    console.log(`Upgrading to ${pkg}  (${channelLabel})${registry ? `  via ${registry}` : ''}...`);

    const r2ChannelHint = pkgTag === 'dev' ? 'dev' : (pkgTag === 'latest' ? 'master' : undefined);
    // Step 1: Install new version (do NOT kill daemon — upgrade may be running from
    // a daemon-managed session, so killing it would kill ourselves).
    let installedEntryScript: string | null = null;
    if ((isGlobal || Boolean(fallbackNodeBin)) && (platform === 'linux' || platform === 'darwin')) {
      // Linux/macOS: the install, the verification, the switch and the restart all
      // run in the detached upgrade script (the one the daemon's own upgrade uses),
      // so nothing below depends on this process or its terminal surviving.
      const { runDetachedPosixUpgrade } = await import('./cli/upgrade-detached.js');
      const code = await runDetachedPosixUpgrade({
        pkgSpec: pkg,
        targetVer: targetVersion,
        registry,
        currentVer: version,
        platform,
        stateDir: imcodesStateDir(),
        home: homedir(),
        ...(r2ChannelHint ? { channel: r2ChannelHint } : {}),
        ...(fallbackNodeBin ? { nodeBin: fallbackNodeBin } : {}),
        ...(fallbackPrefixDir ? { npmPrefix: fallbackPrefixDir } : {}),
      });
      process.exit(code);
    }
    if ((isGlobal || Boolean(fallbackNodeBin)) && platform === 'win32') {
      // Windows: the existing upgrade runner does the install and the restart, detached;
      // this process only follows its log, so a dropped session cannot interrupt it.
      const { runDetachedWindowsUpgrade } = await import('./cli/upgrade-detached.js');
      process.exit(await runDetachedWindowsUpgrade({
        pkgSpec: pkg,
        targetVer: targetVersion,
        registry,
        currentVer: version,
        ...(r2ChannelHint ? { channel: r2ChannelHint } : {}),
        ...(fallbackPrefixDir ? { npmPrefix: fallbackPrefixDir } : {}),
        ...(fallbackNodeBin ? { nodeBin: fallbackNodeBin } : {}),
      }));
    }
    if (isGlobal || Boolean(fallbackNodeBin)) {
      // linux, darwin and win32 returned above. There is no in-place `npm install -g`
      // here any more: that is the path that left 215 half-installed.
      console.error(`Upgrading a global install is not supported on ${platform}.`);
      process.exit(1);
    } else if (runtimeMode.mode === 'dev_exempt' || isPathInsideGitCheckout(selfPath)) {
      const projectRoot = PROJECT_ROOT;
      try {
        if (platform === 'win32') {
          execSync('git pull', { cwd: projectRoot, stdio: 'inherit' });
          execSync('npm run build', { cwd: projectRoot, stdio: 'inherit' });
        } else {
          execSync('git pull && npm run build', { cwd: projectRoot, stdio: 'inherit' });
        }
      } catch {
        console.error('Git pull / build failed.');
        process.exit(1);
      }
    } else {
      console.error(`Refusing unsupported CLI upgrade outside bundled runtime, npm global install, or git checkout (${selfPath}).`);
      process.exit(1);
    }

    // Show new version
    try {
      if (installedEntryScript && existsSync(installedEntryScript)) {
        const newVer = execFileSync(process.execPath, [installedEntryScript, '--version'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
        console.log(`Upgraded to v${newVer}`);
      } else if (platform === 'win32') {
        const newVer = execSync(`"${selfPath}" --version`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
        console.log(`Upgraded to v${newVer}`);
      } else {
        const newVer = execSync(`${selfPath} --version 2>/dev/null || echo unknown`, { encoding: 'utf8' }).trim();
        console.log(`Upgraded to v${newVer}`);
      }
    } catch { /* ignore */ }

    // Step 2: Restart daemon so it picks up the new code.
    // The daemon's own watchdog loop will relaunch with the new version after exit.
    ensureServiceForeground();
    await ensureMacosLaunchTarget();
    if (platform === 'darwin') {
      const plist = resolvePosixDaemonServicePaths().launchAgentPath;
      if (existsSync(plist)) {
        console.log('Restarting daemon via launchctl...');
        restartMacosLaunchdService({ plistPath: plist, ignoreUnloadError: true });
      }
    } else if (platform === 'linux') {
      assertNoActiveWorktreesMigration('restart daemon');
      const userService = resolvePosixDaemonServicePaths().systemdUnitPath;
      if (existsSync(userService)) {
        console.log('Restarting daemon via systemd...');
        execSync(`systemctl --user daemon-reload && systemctl --user restart ${resolvePosixDaemonServicePaths().systemdUnitName}`, { stdio: 'inherit' });
      } else {
        console.log('No user service found. Skipping restart — run "imcodes bind" to install.');
      }
    } else if (platform === 'win32') {
      // Kill daemon process — watchdog will auto-relaunch with new version in ~5s.
      console.log('Restarting daemon (watchdog will relaunch with new version)...');
      const pidFile = resolve(resolveImcodesHome(), 'daemon.pid');
      try {
        const pid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
        if (pid && pid !== process.pid) {
          try { execSync(`taskkill /f /pid ${pid}`, { stdio: 'ignore' }); } catch { /* not running */ }
        }
      } catch { /* no PID file */ }
    }
    console.log('Done.');
  });

program
  .command('restart')
  .description('Restart the imcodes daemon service')
  .action(async () => {
    try {
      assertNoActiveWorktreesMigration('restart daemon');
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    ensureServiceForeground();
    await ensureMacosLaunchTarget();
    const platform = process.platform;
    if (platform === 'darwin') {
      const plist = resolvePosixDaemonServicePaths().launchAgentPath;
      if (!existsSync(plist)) { console.error(`Plist not found: ${plist}`); process.exit(1); }
      console.log('Restarting via launchctl...');
      try {
        restartMacosLaunchdService({ plistPath: plist });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    } else if (platform === 'linux') {
      const userService = resolvePosixDaemonServicePaths().systemdUnitPath;
      const isUserService = existsSync(userService);
      console.log('Restarting via systemd...');
      if (isUserService) {
        execSync(`systemctl --user restart ${resolvePosixDaemonServicePaths().systemdUnitName}`, { stdio: 'inherit' });
      } else {
        console.error('No user service found. Run "imcodes bind" to install.');
        process.exit(1);
      }
    } else if (platform === 'win32') {
      // Use the single reusable ensureDaemonRunning() that handles all
      // edge cases: orphan daemons holding the named pipe, crash-loop
      // watchdogs from the BOM bug, missing PID files, etc.
      const { ensureDaemonRunning } = await import('./util/windows-daemon.js');
      if (!ensureDaemonRunning(process.pid)) {
        console.error('Watchdog not found. Run "imcodes bind" first.');
        process.exit(1);
      }
      console.log('Daemon restarted (orphans cleared, fresh watchdog launched).');
    } else {
      console.error(`Unsupported platform: ${platform}`); process.exit(1);
    }
    console.log('Done.');
  });

program
  .command('connect')
  .description('Connect to a transport provider')
  .argument('<provider>', 'Provider name (e.g. openclaw)')
  .option('--url <url>', 'Provider URL (default: auto-detect)')
  .option('--token <token>', 'Auth token (default: auto-detect from provider config)')
  .option('--insecure', 'Allow non-TLS connections to remote hosts')
  .action(async (provider: string, opts: { url?: string; token?: string; insecure?: boolean }) => {
    if (provider !== 'openclaw') {
      console.error(`Unknown provider: ${provider}. Supported providers: openclaw`);
      process.exit(1);
    }

    const { resolveToken, saveConfig } = await import('./agent/openclaw-config.js');

    // Resolve URL
    const url = opts.url ?? 'ws://127.0.0.1:18789';

    // Check non-localhost + non-TLS without --insecure
    const isLocalhost = url.startsWith('ws://127.') || url.startsWith('ws://localhost') || url.startsWith('ws://[::1]');
    const isTLS = url.startsWith('wss://');
    if (!isLocalhost && !isTLS && !opts.insecure) {
      console.error(`Error: Non-TLS connection to a remote host requires --insecure flag.`);
      console.error(`  URL: ${url}`);
      console.error(`  Use --insecure to allow, or change the URL to wss://`);
      process.exit(1);
    }

    // Resolve token
    const token = resolveToken(opts.token);
    if (!token) {
      console.error(`Error: No auth token found.`);
      console.error(`  Provide one via --token, OPENCLAW_GATEWAY_TOKEN env var,`);
      console.error(`  or place it in ~/.openclaw/openclaw.json → gateway.auth.token`);
      process.exit(1);
    }

    // Save config — daemon's autoReconnectProviders reads this on startup
    await saveConfig({ url, token });
    console.log(`Config saved. Restarting daemon...`);
    ensureServiceForeground();
    await ensureMacosLaunchTarget();
    const platform = process.platform;
    if (platform === 'darwin') {
      const plist = resolvePosixDaemonServicePaths().launchAgentPath;
      if (existsSync(plist)) {
        restartMacosLaunchdService({ plistPath: plist, ignoreUnloadError: true });
      }
    } else if (platform === 'linux') {
      const userService = resolvePosixDaemonServicePaths().systemdUnitPath;
      if (existsSync(userService)) {
        execSync(`systemctl --user restart ${resolvePosixDaemonServicePaths().systemdUnitName}`, { stdio: 'inherit' });
      } else {
        console.log('No user service found. Run "imcodes restart" manually after installing with "imcodes bind".');
      }
    }
    console.log(`Connected to ${provider}.`);
  });

program
  .command('disconnect')
  .description('Disconnect from a transport provider')
  .argument('<provider>', 'Provider name (e.g. openclaw)')
  .action(async (provider: string) => {
    if (provider !== 'openclaw') {
      console.error(`Unknown provider: ${provider}. Supported providers: openclaw`);
      process.exit(1);
    }

    const { removeConfig } = await import('./agent/openclaw-config.js');

    // Remove saved config so daemon won't auto-reconnect
    await removeConfig();

    // Restart daemon to drop the active connection
    console.log(`Restarting daemon to disconnect...`);
    ensureServiceForeground();
    await ensureMacosLaunchTarget();
    const platform = process.platform;
    if (platform === 'darwin') {
      const plist = resolvePosixDaemonServicePaths().launchAgentPath;
      if (existsSync(plist)) {
        restartMacosLaunchdService({ plistPath: plist, ignoreUnloadError: true });
      }
    } else if (platform === 'linux') {
      const userService = resolvePosixDaemonServicePaths().systemdUnitPath;
      if (existsSync(userService)) {
        execSync(`systemctl --user restart ${resolvePosixDaemonServicePaths().systemdUnitName}`, { stdio: 'inherit' });
      } else {
        console.log('No user service found. Run "imcodes restart" manually after installing with "imcodes bind".');
      }
    }
    console.log(`Disconnected from ${provider}.`);
  });

program
  .command('doctor')
  .description('Check what needs your attention (macOS: Full Disk Access for the daemon and the agent sessions it starts)')
  .option('--json', 'Output as JSON')
  .action(async (opts: { json?: boolean }) => {
    const { runDoctor } = await import('./cli/doctor.js');
    process.exitCode = runDoctor(opts);
  });

program
  .command('repair-watchdog')
  .alias('r')
  .description('Regenerate Windows daemon watchdog files and (re)start the watchdog (alias: r)')
  .option('--preserve-registration', 'Preserve an existing watchdog registration during upgrade')
  .action(async () => {
    if (process.platform !== 'win32') {
      console.log('This command is only needed on Windows.');
      return;
    }
    const { regenerateAllArtifacts } = await import('./util/windows-launch-artifacts.js');
    const result = await regenerateAllArtifacts();
    if (!result.launchMode) {
      console.error(`Watchdog registration was not repaired (${result.registration}). Existing startup policy was preserved.`);
      process.exitCode = 1;
      return;
    }
    // Use the single reusable ensureDaemonRunning() that handles every
    // edge case (orphan daemons, crash-loop watchdogs, stale PID files).
    const { ensureDaemonRunning } = await import('./util/windows-daemon.js');
    if (ensureDaemonRunning(process.pid, result.launchMode)) {
      console.log('Watchdog files regenerated and daemon restarted.');
    } else {
      console.error(`Watchdog registration status: ${result.registration}. Daemon restart could not be confirmed.`);
      process.exitCode = 1;
    }
  });

program
  .command('recover-service')
  .description('One bounded check for a falsely-active daemon unit (run by imcodes-recovery.timer)')
  .action(async () => {
    // Executed by the shipped oneshot unit, outside imcodes.service's cgroup,
    // because a zombie main process cannot run its own recovery.
    const { runShippedServiceRecovery } = await import('./daemon/service-recovery-runner.js');
    const outcome = await runShippedServiceRecovery();
    console.log(JSON.stringify(outcome));
  });

// SQLite chat retention only. JSONL/native CLI history keep their existing policies.
program.command('history').description('Manage local SQLite chat history')
  .command('keep [days-or-off]')
  .description('Show retention, keep N days, or turn daily SQLite cleanup off')
  .allowExcessArguments(false)
  .addHelpText('after', '\nExamples: imcodes history keep 3 | imcodes history keep | imcodes history keep off\n' +
    'Default: off. Cleanup runs at 03:00 in the daemon server local timezone; first enable waits until the next 03:00.\n' +
    'JSONL cleanup is unchanged. Purged ranges are not restored from JSONL, even after off.\n' +
    'Invalid/missing event timestamps are kept conservatively. No VACUUM is run.')
  .action(async (value?: string) => {
    const { getHistoryKeep, setHistoryKeep } = await import('./store/history-retention.js');
    const keepDays = value === undefined ? getHistoryKeep() : setHistoryKeep(value);
    console.log(JSON.stringify({ keepDays, note: value === undefined
      ? 'SQLite chat retention; null means off. JSONL cleanup is unchanged.'
      : 'Saved. A running daemon applies the schedule automatically; otherwise at next start. Cleanup is at server-local 03:00; purged ranges are not restored.' }));
  });

program
  .command('rcu [args...]')
  .alias('computer-use')
  .description('Remote Computer Use (RCU) CLI for desktop/browser/shell_session1 automation (`imcodes rcu docs` for guide)')
  .helpOption(false)
  .passThroughOptions()
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
    const { runMachineRcuCli } = await import('./cli/machine-rcu.js');
    const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
    let forwarded = args;
    if (Array.isArray(rawArgs)) {
      const idx = rawArgs.findIndex((token) => token === 'rcu' || token === 'computer-use');
      if (idx >= 0) {
        forwarded = rawArgs.slice(idx + 1);
      }
    }
    process.exitCode = await runMachineRcuCli(forwarded);
  });

// ── Memory search CLI ────────────────────────────────────────────────────────

const memoryCmd = program
  .command('memory')
  .description('Search and inspect local agent memory');

for (const [name, enabled, description] of [
  ['enable', true, 'Enable persistent daemon memory recording and indexing'],
  ['disable', false, 'Disable persistent daemon memory recording and indexing'],
] as const) {
  memoryCmd.command(name).description(description).action(async () => {
    const { setMemoryDaemonEnabled } = await import('./store/memory-daemon-switch.js');
    const status = setMemoryDaemonEnabled(enabled);
    console.log(JSON.stringify({ status: status.enabled ? 'enabled' : 'disabled', enabled: status.enabled }));
  });
}

memoryCmd.command('status').description('Show persistent daemon memory switch status').action(async () => {
  const { getMemoryDaemonSwitchStatus } = await import('./store/memory-daemon-switch.js');
  const status = getMemoryDaemonSwitchStatus();
  console.log(JSON.stringify({ status: status.enabled ? 'enabled' : 'disabled', enabled: status.enabled }));
});

memoryCmd
  .command('mcp')
  .description('Run the daemon memory MCP server over stdio')
  .action(async () => {
    const { runMemoryMcpServer } = await import('./daemon/memory-mcp-server.js');
    await runMemoryMcpServer();
  });

memoryCmd
  .command('search [query]')
  .description('Search local memory (processed summaries and raw events)')
  .option('--format <format>', 'Output format: json, document, table', 'table')
  .option('--repo <repo>', 'Filter by canonical repository ID')
  .option('--class <class>', 'Filter by projection class: recent_summary, durable_memory_candidate')
  .option('--raw', 'Include raw unprocessed events', false)
  .option('--limit <n>', 'Maximum results', '50')
  .action(async (query: string | undefined, opts: Record<string, string | boolean>) => {
    const { searchLocalMemory, formatSearchResults } = await import('./context/memory-search.js');
    const result = searchLocalMemory({
      query: query || undefined,
      repo: typeof opts.repo === 'string' ? opts.repo : undefined,
      projectionClass: typeof opts.class === 'string' ? opts.class as 'recent_summary' | 'durable_memory_candidate' : undefined,
      includeRaw: opts.raw === true,
      limit: Number(opts.limit) || 50,
    });
    const format = (typeof opts.format === 'string' ? opts.format : 'table') as 'json' | 'document' | 'table';
    console.log(formatSearchResults(result, format));
  });

memoryCmd
  .command('list')
  .description('List recent processed memory summaries')
  .option('--format <format>', 'Output format: json, document, table', 'table')
  .option('--repo <repo>', 'Filter by canonical repository ID')
  .option('--limit <n>', 'Maximum results', '20')
  .action(async (opts: Record<string, string>) => {
    const { searchLocalMemory, formatSearchResults } = await import('./context/memory-search.js');
    const result = searchLocalMemory({
      repo: opts.repo || undefined,
      limit: Number(opts.limit) || 20,
    });
    const format = (opts.format || 'table') as 'json' | 'document' | 'table';
    console.log(formatSearchResults(result, format));
  });

memoryCmd
  .command('stats')
  .description('Show aggregate memory statistics')
  .option('--format <format>', 'Output format: json, table', 'table')
  .option('--repo <repo>', 'Filter by canonical repository ID')
  .action(async (opts: Record<string, string>) => {
    const { searchLocalMemory } = await import('./context/memory-search.js');
    const result = searchLocalMemory({
      repo: opts.repo || undefined,
      includeRaw: true,
      limit: 0,
    });
    const { stats } = result;
    if (opts.format === 'json') {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      console.log(`Total records:      ${stats.totalRecords}`);
      console.log(`Recent summaries:   ${stats.recentSummaryCount}`);
      console.log(`Durable candidates: ${stats.durableCandidateCount}`);
      console.log(`Projects:           ${stats.projectCount}`);
    }
  });

const configCmd = program
  .command('config')
  .description('Inspect or update local ~/.imcodes/config.yaml settings');

configCmd
  .command('auto-upgrade')
  .addArgument(new Argument('[mode]', 'Auto-upgrade mode: on, off, or status').choices(['on', 'off', 'status']))
  .allowExcessArguments(false)
  .description('Turn daemon automatic upgrades on or off, or inspect current status (respects IMCODES_DISABLE_AUTO_UPGRADE)')
  .option('--json', 'Output structured status as JSON')
  .addHelpText('after', `
Examples:
  imcodes config auto-upgrade status   Show effective status and config.yaml value
  imcodes config auto-upgrade off      Disable automatic daemon upgrades in config.yaml
  imcodes config auto-upgrade on       Enable automatic daemon upgrades in config.yaml

Note:
  Changes take effect for automatic upgrades without restarting a running daemon.
  Manual upgrades remain available even when automatic upgrades are off.
  IMCODES_DISABLE_AUTO_UPGRADE=1 or true in the environment overrides config.yaml to off.`)
  .action(async (mode: 'on' | 'off' | 'status' | undefined, opts: { json?: boolean }) => {
    const { getDaemonAutoUpgradeStatus, setDaemonAutoUpgrade } = await import('./config.js');
    const resolvedMode = mode ?? 'status';
    const status = resolvedMode === 'on'
      ? setDaemonAutoUpgrade(true)
      : resolvedMode === 'off'
        ? setDaemonAutoUpgrade(false)
        : getDaemonAutoUpgradeStatus();

    if (opts.json) {
      console.log(JSON.stringify(status));
      return;
    }

    const effectiveLabel = status.enabled ? 'on' : 'off';
    const configLabel = status.configured ? 'true' : 'false';
    if (resolvedMode === 'status') {
      console.log(`Auto-upgrade: ${effectiveLabel}`);
      console.log(`Config:       ${status.configPath} (daemon.autoUpgrade: ${configLabel})`);
      if (status.disabledByEnv) {
        console.log('Warning:      overridden to off by IMCODES_DISABLE_AUTO_UPGRADE environment variable.');
      }
      return;
    }

    console.log(`Updated ${status.configPath}: daemon.autoUpgrade = ${configLabel} (effective: ${effectiveLabel}).`);
    if (status.disabledByEnv) {
      console.log('Warning: automatic upgrades remain off because IMCODES_DISABLE_AUTO_UPGRADE is set.');
    } else if (resolvedMode === 'on') {
      console.log('Running daemons pick up this change automatically without restarting.');
    }
  });

configCmd
  .command('worktrees [path]')
  .allowExcessArguments(false)
  .description('Inspect, set, or reset the default daemon git worktrees root directory (`daemon.worktreesRoot`)')
  .option('--reset', 'Reset daemon.worktreesRoot to the default state directory path')
  .option('--json', 'Output structured status as JSON')
  .addHelpText('after', `
Examples:
  imcodes config worktrees                      Show effective worktrees root and config.yaml value
  imcodes config worktrees /mnt/disk/worktrees  Set daemon.worktreesRoot (creates directory if needed)
  imcodes config worktrees --reset              Remove daemon.worktreesRoot override from config.yaml

Note:
  This only updates daemon.worktreesRoot for new worktrees and tools.
  To relocate existing worktrees safely, run: imcodes worktrees migrate <target>`)
  .action(async (targetPath: string | undefined, opts: { reset?: boolean; json?: boolean }) => {
    const { getWorktreesRootStatus, setDaemonWorktreesRoot } = await import('./config.js');
    if (opts.reset && targetPath !== undefined) {
      throw new Error('Cannot specify both a path and --reset');
    }
    const status = opts.reset
      ? setDaemonWorktreesRoot(null)
      : targetPath !== undefined
        ? setDaemonWorktreesRoot(targetPath)
        : getWorktreesRootStatus();

    if (opts.json) {
      console.log(JSON.stringify(status));
      return;
    }

    if (opts.reset) {
      console.log(`Updated ${status.configPath}: removed daemon.worktreesRoot (effective: ${status.effectiveRoot}).`);
    } else if (targetPath !== undefined) {
      console.log(`Updated ${status.configPath}: daemon.worktreesRoot = ${status.configured} (effective: ${status.effectiveRoot}).`);
    } else {
      console.log(`Worktrees root: ${status.effectiveRoot} (${status.source})`);
      console.log(`Config:         ${status.configPath} (daemon.worktreesRoot: ${status.configured ?? 'unset'})`);
    }
    if (status.overriddenByEnv) {
      console.log(`Warning: overridden by IMCODES_WORKTREES_ROOT=${status.envOverride}.`);
    }
  });

const worktreesCmd = program
  .command('worktrees')
  .description('Inspect or migrate daemon git worktrees');

worktreesCmd
  .command('migrate <target>')
  .allowExcessArguments(false)
  .description('Safely migrate existing daemon git worktrees to a new directory and update config/DB references')
  .option('--dry-run', 'Preview discovered worktrees and blockers without modifying files, SQLite, or config.yaml')
  .option('--no-config', 'Do not update daemon.worktreesRoot in config.yaml after migration')
  .option('--json', 'Output structured migration result as JSON')
  .action(async (target: string, opts: { dryRun?: boolean; config?: boolean; json?: boolean }) => {
    const { migrateDaemonWorktrees } = await import('./daemon/worktrees-migration.js');
    const result = await migrateDaemonWorktrees({
      targetRoot: target,
      dryRun: Boolean(opts.dryRun),
      updateConfig: opts.config !== false,
    });

    if (opts.json) {
      console.log(JSON.stringify(result));
      if (!result.ok) {
        process.exitCode = 1;
      }
      return;
    }

    const prefix = result.dryRun ? '[dry-run] ' : '';
    console.log(`${prefix}Worktrees migration: ${result.sourceRoot} -> ${result.targetRoot}`);
    console.log(`${prefix}Discovered: ${result.discovered}, Migrated: ${result.migrated.length}, Failed: ${result.failed.length}, DB pairs updated: ${result.dbUpdatedPairs}, Config updated: ${result.configUpdated}`);
    for (const blocker of result.blockers) {
      console.error(`Blocker (${blocker.kind}): ${blocker.message}`);
    }
    for (const item of result.failed) {
      console.error(`Failed: ${item.srcRepo} -> ${item.dstRepo}: ${item.error}`);
    }
    if (!result.ok) {
      process.exitCode = 1;
    }
  });

  program
    .command('machines [args...]')
    .description('List controllable IM.codes controlled nodes (no LLM involvement)')
    .helpOption(false)
    .passThroughOptions()
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
      const { runMachinesCli } = await import('./cli/machine-exec.js');
      const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
      let forwarded = args;
      if (Array.isArray(rawArgs)) {
        const idx = rawArgs.indexOf('machines', 2);
        if (idx >= 0) forwarded = rawArgs.slice(idx + 1);
      }
      const result = await runMachinesCli(forwarded);
      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }
    });

  program
    .command('exec [args...]')
    .description('Execute a one-shot command on a CLI-enabled controlled node (no LLM involvement)')
    .helpOption(false)
    .passThroughOptions()
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
      const { runMachineExecCli } = await import('./cli/machine-exec.js');
      const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
      let forwarded = args;
      if (Array.isArray(rawArgs)) {
        const idx = rawArgs.indexOf('exec', 2);
        if (idx >= 0) forwarded = rawArgs.slice(idx + 1);
      }
      const result = await runMachineExecCli(forwarded);
      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }
    });

program
  .command('file [args...]')
  .description('Transfer files to/from controlled nodes (send | fetch)')
  .helpOption(false)
  .passThroughOptions()
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
    const { runMachineFileCli } = await import('./cli/machine-file.js');
    const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
    let forwarded = args;
    if (Array.isArray(rawArgs)) {
      const idx = rawArgs.indexOf('file', 2);
      if (idx >= 0) {
        forwarded = rawArgs.slice(idx + 1);
      }
    }
    const result = await runMachineFileCli(forwarded);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  });

program
  .command('apps [args...]')
  .description('Manage daemon-supervised local Mini-Apps (list | status | create | start | stop | restart | logs | schema | backup | uninstall)')
  .helpOption(false)
  .passThroughOptions()
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
    const { runMiniAppsCli } = await import('./cli/mini-apps.js');
    const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
    let forwarded = args;
    if (Array.isArray(rawArgs)) {
      const idx = rawArgs.indexOf('apps');
      if (idx >= 0) {
        forwarded = rawArgs.slice(idx + 1);
      }
    }
    const result = await runMiniAppsCli(forwarded);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.exitCode !== 0) {
      const err = new Error(result.stderr.trim() || `apps exited with code ${result.exitCode}`) as Error & { exitCode?: number };
      err.exitCode = result.exitCode;
      throw err;
    }
  });

program
  .command('cloud-docs [args...]')
  .description('Unified Cloud Docs & ONLYOFFICE Document Builder CLI (`imcodes cloud-docs docs` for guide)')
  .helpOption(false)
  .passThroughOptions()
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
    const { runCloudDocsCli } = await import('./cli/cloud-docs.js');
    const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
    let forwarded = args;
    if (Array.isArray(rawArgs)) {
      const idx = rawArgs.indexOf('cloud-docs');
      if (idx >= 0) {
        forwarded = rawArgs.slice(idx + 1);
      }
    }
    const result = await runCloudDocsCli(forwarded);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.exitCode !== 0) {
      const err = new Error(result.stderr.trim() || `cloud-docs exited with code ${result.exitCode}`) as Error & { exitCode?: number };
      err.exitCode = result.exitCode;
      throw err;
    }
  });

program
  .command('external-mcp [args...]')
  .description('Register, list, unregister, or serve local External MCP v1 providers (stdio | http)')
  .helpOption(false)
  .passThroughOptions()
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
    const { runExternalMcpCli } = await import('./cli/external-mcp-cli.js');
    const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
    let forwarded = args;
    if (Array.isArray(rawArgs)) {
      const idx = rawArgs.indexOf('external-mcp');
      if (idx >= 0) {
        forwarded = rawArgs.slice(idx + 1);
      }
    }
    const result = await runExternalMcpCli(forwarded);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.exitCode !== 0) {
      const err = new Error(result.stderr.trim() || `external-mcp exited with code ${result.exitCode}`) as Error & { exitCode?: number };
      err.exitCode = result.exitCode;
      throw err;
    }
  });

program
  .command('guide [args...]')
  .description('Offline IM.codes 7-language user manual lookup (list | <chapter> | search <query>)')
  .helpOption(false)
  .passThroughOptions()
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
    const { runGuideCli } = await import('./cli/guide.js');
    const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
    let forwarded = args;
    if (Array.isArray(rawArgs)) {
      const idx = rawArgs.indexOf('guide');
      if (idx >= 0) forwarded = rawArgs.slice(idx + 1);
    }
    const result = await runGuideCli(forwarded);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  });

program
  .command('live-control [args...]')
  .description('Manage local MiniCPM-o Live Control setup (setup-minicpm | status | start | stop | restart)')
  .helpOption(false)
  .passThroughOptions()
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action(async (args: string[], _opts: Record<string, unknown>, cmd: Command) => {
    const { runLiveControlCli } = await import('./cli/live-control.js');
    const rawArgs = (cmd.parent as { rawArgs?: string[] } | undefined)?.rawArgs;
    let forwarded = args;
    if (Array.isArray(rawArgs)) {
      const idx = rawArgs.indexOf('live-control');
      if (idx >= 0) forwarded = rawArgs.slice(idx + 1);
    }
    const result = await runLiveControlCli(forwarded);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  });

return program;
}

export const program = createProgram();

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry) === fileURLToPath(import.meta.url);
  }
}

export function runCli(argv: string[] = process.argv): void {
  // Every CLI command is a helper process; the daemon marks itself in startup().
  markNonDaemonProcess();
program.parseAsync(argv).catch((err: unknown) => {
  const exitCode = typeof err === 'object' && err && 'exitCode' in err
    ? Number((err as { exitCode?: unknown }).exitCode)
    : null;
  const code = typeof err === 'object' && err && 'code' in err
    ? String((err as { code?: unknown }).code ?? '')
    : '';

  if (exitCode === 0 || code === 'commander.help' || code === 'commander.version') {
    process.exitCode = 0;
    return;
  }

  logger.error({ err }, 'Fatal error');
  process.exit(exitCode && exitCode > 0 ? exitCode : 1);
});
}

if (isMainModule()) runCli();
