import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  RECOVERY_SERVICE_UNIT,
  RECOVERY_TIMER_UNIT,
  renderRecoveryService,
  renderRecoveryTimer,
} from './systemd-unit.js';

/**
 * Install/refresh/remove the shipped external recovery trigger.
 *
 * Idempotent by construction: unit files are rewritten only when their content
 * actually changes, and `daemon-reload`/`enable` run only when something changed
 * or the timer is not yet enabled/active, or a previous reload failed. A
 * healthy re-run therefore does not mutate the service manager.
 */

export interface RecoveryUnitDeps {
  serviceDir: string;
  readFile: (path: string) => string | null;
  writeFile: (path: string, content: string) => void;
  removeFile: (path: string) => void;
  exists: (path: string) => boolean;
  /** True only if the timer is enabled and active. */
  isTimerEnabled: () => boolean;
  needsDaemonReload?: () => boolean;
  runSystemctl: (args: string[]) => void;
}

export interface RecoveryInstallOutcome {
  serviceWritten: boolean;
  timerWritten: boolean;
  reloaded: boolean;
  enabled: boolean;
}

export function defaultRecoveryUnitDeps(): RecoveryUnitDeps {
  const serviceDir = join(homedir(), '.config', 'systemd', 'user');
  return {
    serviceDir,
    readFile: (path) => {
      try { return readFileSync(path, 'utf8'); } catch { return null; }
    },
    writeFile: (path, content) => {
      mkdirSync(serviceDir, { recursive: true });
      writeFileSync(path, content, 'utf8');
    },
    removeFile: (path) => { try { unlinkSync(path); } catch { /* already absent */ } },
    exists: (path) => existsSync(path),
    isTimerEnabled: () => {
      try {
        return ['enabled', 'enabled-runtime', 'static'].includes(execFileSync('systemctl', ['--user', 'is-enabled', RECOVERY_TIMER_UNIT], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
        }).trim()) && execFileSync('systemctl', ['--user', 'is-active', RECOVERY_TIMER_UNIT], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
        }).trim() === 'active';
      } catch {
        return false;
      }
    },
    needsDaemonReload: () => [RECOVERY_SERVICE_UNIT, RECOVERY_TIMER_UNIT].some((unit) => {
      try {
        return execFileSync('systemctl', ['--user', 'show', unit, '-p', 'NeedDaemonReload', '--value'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
        }).trim() === 'yes';
      } catch {
        return false;
      }
    }),
    runSystemctl: (args) => {
      // Installation must never report the recovery trigger as enabled when
      // daemon-reload/enable actually failed. Callers already surface install
      // failures; swallowing this error would leave the production wedge
      // silently unfixed.
      execFileSync('systemctl', ['--user', ...args], { stdio: 'ignore', timeout: 5_000 });
    },
  };
}

/** Only the exact three-argument form emitted by the recovery renderer. */
function recoveryCommandArgs(command: string): [string, string] | undefined {
  const match = /^("(?:[^"\\]|\\.)*"|\S+)\s+("(?:[^"\\]|\\.)*"|\S+)\s+recover-service\s*$/.exec(command);
  if (!match) return undefined;
  try {
    const unquote = (arg: string) => (arg.startsWith('"') ? JSON.parse(arg) as string : arg).replace(/%%/g, '%');
    const node = unquote(match[1]!);
    const entry = unquote(match[2]!);
    return /\/node(?:[0-9._-].*)?$/.test(node) && /\/dist\/src\/index\.js$/.test(entry) ? [node, entry] : undefined;
  } catch { return undefined; }
}

export function installRecoveryUnits(
  execStart: string,
  deps: RecoveryUnitDeps = defaultRecoveryUnitDeps(),
  options: { upgrade?: boolean } = {},
): RecoveryInstallOutcome {
  const servicePath = join(deps.serviceDir, RECOVERY_SERVICE_UNIT);
  const timerPath = join(deps.serviceDir, RECOVERY_TIMER_UNIT);
  const serviceBody = renderRecoveryService(execStart);
  const timerBody = renderRecoveryTimer();

  const currentService = deps.readFile(servicePath);
  const currentTimer = deps.readFile(timerPath);
  // Upgrade is maintenance, not a new enrolment. In particular the timer
  // schedule and other administrator-owned fields are independent of package
  // versions. Repair a missing component; update only our recovery command.
  let nextService = serviceBody;
  let nextTimer = timerBody;
  if (options.upgrade) {
    const command = currentService === null ? undefined : /^ExecStart=(.*)$/m.exec(currentService);
    const ours = currentService?.includes('Description=IM.codes daemon false-active recovery check') === true;
    const ownedCommand = command && recoveryCommandArgs(command[1]!);
    const desiredCommand = recoveryCommandArgs(execStart);
    const timerUnit = currentTimer && /^Unit=(.*)$/m.exec(currentTimer)?.[1]?.trim();
    // Do not install a trigger for an unrelated service or redirect a user's
    // custom timer to ours. Name alone is not ownership.
    if ((currentService !== null && (!ours || (command && !ownedCommand)))
        || (timerUnit && timerUnit !== RECOVERY_SERVICE_UNIT)) {
      throw new Error('custom recovery units left unchanged');
    }
    if (currentService !== null) {
      if (command) {
        const healthy = ownedCommand && desiredCommand
          && ownedCommand[1] === desiredCommand[1] && deps.exists(ownedCommand[0]);
        nextService = healthy ? currentService : currentService.replace(/^ExecStart=.*$/m, () => 'ExecStart=' + execStart);
      } else {
        nextService = currentService.replace(/(^\[Service\]\s*$)/m, (_line) => _line + '\nExecStart=' + execStart);
        if (!nextService.includes('ExecStart=')) nextService = serviceBody;
      }
    }
    if (currentTimer !== null && /^\s*\[Timer\]\s*$/m.test(currentTimer)
        && /^\s*On(?:Calendar|BootSec|StartupSec|ActiveSec|UnitActiveSec|UnitInactiveSec|ClockChange|TimezoneChange)\s*=\s*\S/m.test(currentTimer)) {
      nextTimer = currentTimer;
    }
  }
  const serviceWritten = currentService !== nextService;
  if (serviceWritten) deps.writeFile(servicePath, nextService);
  const timerWritten = currentTimer !== nextTimer;
  if (timerWritten) deps.writeFile(timerPath, nextTimer);

  const changed = serviceWritten || timerWritten;
  // A previous attempt may have written the files before daemon-reload
  // failed. Matching bytes alone do not prove the manager loaded them.
  const reloaded = changed || Boolean(deps.needsDaemonReload?.());
  if (reloaded) deps.runSystemctl(['daemon-reload']);

  // A previously enabled but inactive timer still needs enable --now.
  // Skip an already enabled and active timer to keep a re-run side-effect free.
  const alreadyEnabled = deps.isTimerEnabled();
  const enabled = (!options.upgrade && reloaded) || !alreadyEnabled;
  if (enabled) deps.runSystemctl(['enable', '--now', RECOVERY_TIMER_UNIT]);

  return { serviceWritten, timerWritten, reloaded, enabled };
}

export function removeRecoveryUnits(
  deps: RecoveryUnitDeps = defaultRecoveryUnitDeps(),
): { removed: string[] } {
  const removed: string[] = [];
  const servicePath = join(deps.serviceDir, RECOVERY_SERVICE_UNIT);
  const timerPath = join(deps.serviceDir, RECOVERY_TIMER_UNIT);
  if (deps.exists(timerPath) || deps.exists(servicePath)) {
    deps.runSystemctl(['disable', '--now', RECOVERY_TIMER_UNIT]);
  }
  for (const [path, unit] of [[timerPath, RECOVERY_TIMER_UNIT], [servicePath, RECOVERY_SERVICE_UNIT]] as const) {
    if (!deps.exists(path)) continue;
    deps.removeFile(path);
    removed.push(unit);
  }
  if (removed.length > 0) deps.runSystemctl(['daemon-reload']);
  return { removed };
}
