/**
 * Unified, idempotent, non-fatal Linux daemon keepalive backfill.
 *
 * Ensures an enrolled, non-disabled default Linux `imcodes.service` has every
 * recovery and keepalive layer without manual intervention on fresh installs,
 * startups, and upgrades:
 *   A. Service unit directive repair (`Restart=always`, `RestartSec=5`, `OOMPolicy=continue`, etc.)
 *   B. External false-active / failed-unit recovery units (`imcodes-recovery.service`/`.timer`)
 *   C. `loginctl enable-linger` (only when not already `yes`)
 *   D. Outside-of-`user@<uid>.service` Layer 1: `/etc/systemd/system/user@<uid>.service.d/imcodes-keepalive.conf`
 *      (zero `sudo` calls when already matching; best-effort root / `sudo -n` otherwise)
 *   E. Outside-of-`user@<uid>.service` Layer 2: single marked user `crontab` watchdog line
 *      (`# imcodes-keepalive`), preserving all existing user entries and never overriding
 *      an explicit `systemctl --user stop` or `disable`.
 */
import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePosixDaemonServicePaths } from './posix-daemon-service.js';
import { enableSystemdUserLinger, resolveSystemdLingerUser } from './systemd-linger.js';
import { installRecoveryUnits, type RecoveryUnitDeps } from './systemd-recovery-install.js';
import { repairInstalledSystemdServiceUnit } from './systemd-unit-repair.js';
import {
  isManagedImcodesSystemdUnit,
  RECOVERY_SERVICE_UNIT,
  RECOVERY_TIMER_UNIT,
  renderRecoveryExecStart,
} from './systemd-unit.js';

export const LINUX_KEEPALIVE_CRON_MARKER = '# imcodes-keepalive';
export const LINUX_USER_SERVICE_DROPIN_NAME = 'imcodes-keepalive.conf';
export const LINUX_USER_SERVICE_DROPIN_CONTENT = '[Service]\nRestart=always\nRestartSec=5\n';

/**
 * Cron line executed outside `user@<uid>.service` so `pam_systemd` revives a
 * dead user manager and systemd restarts `default.target`. Only resets/starts
 * units that are explicitly enabled AND in `ActiveState=failed`, never
 * overriding intentional `inactive`/`deactivating` stops or `disabled` units.
 */
export const LINUX_KEEPALIVE_CRON_LINE =
  '*/2 * * * * XDG_RUNTIME_DIR="/run/user/$(id -u)" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$(id -u)/bus" '
  + "sh -c 's=$(systemctl --user is-enabled imcodes.service 2>/dev/null); "
  + 'case "$s" in enabled|enabled-runtime|static) '
  + 'if [ "$(systemctl --user show imcodes.service -p ActiveState --value 2>/dev/null)" = "failed" ]; then '
  + 'systemctl --user reset-failed imcodes.service >/dev/null 2>&1; '
  + 'systemctl --user start imcodes.service >/dev/null 2>&1; fi;; esac; '
  + 't=$(systemctl --user is-enabled imcodes-recovery.timer 2>/dev/null); '
  + 'case "$t" in enabled|enabled-runtime|static) '
  + 'if [ "$(systemctl --user show imcodes-recovery.timer -p ActiveState --value 2>/dev/null)" = "failed" ]; then '
  + 'systemctl --user reset-failed imcodes-recovery.timer >/dev/null 2>&1; '
  + `systemctl --user start imcodes-recovery.timer >/dev/null 2>&1; fi;; esac' >/dev/null 2>&1 ${LINUX_KEEPALIVE_CRON_MARKER}`;

export interface KeepaliveCrontabReconcileResult {
  next: string;
  changed: boolean;
}

/**
 * Pure crontab reconciler: preserves every non-managed line verbatim, replaces
 * a drifted `# imcodes-keepalive` entry in place, removes duplicate marker lines,
 * and returns `changed: false` when the exact line is already present once.
 */
export function reconcileKeepaliveCrontab(
  existing: string | null | undefined,
  desiredLine: string = LINUX_KEEPALIVE_CRON_LINE,
): KeepaliveCrontabReconcileResult {
  const source = existing ?? '';
  const hasTrailingNewline = source.endsWith('\n');
  const rawLines = source.length === 0 ? [] : source.split('\n');
  if (hasTrailingNewline) rawLines.pop();

  let markerCount = 0;
  let exactMatch = false;
  let replaced = false;
  const output: string[] = [];

  for (const line of rawLines) {
    if (line.includes(LINUX_KEEPALIVE_CRON_MARKER)) {
      markerCount++;
      if (!replaced) {
        replaced = true;
        exactMatch = line === desiredLine;
        output.push(desiredLine);
      }
      // Drop any duplicate marker lines.
      continue;
    }
    output.push(line);
  }

  if (!replaced) {
    output.push(desiredLine);
    return { next: `${output.join('\n')}\n`, changed: true };
  }
  if (markerCount === 1 && exactMatch) {
    return { next: source, changed: false };
  }
  return { next: `${output.join('\n')}\n`, changed: true };
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: ExecFileSyncOptions,
) => string | Buffer;

export interface EnsureLinuxDaemonKeepaliveOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  user?: string | null;
  nodePath?: string;
  entryPath?: string;
  /** Test seam only: bypass the `VITEST`/`NODE_ENV=test` guard when using injected deps. */
  allowInTest?: boolean;
  skipUnitRepair?: boolean;
  skipRecovery?: boolean;
  skipLinger?: boolean;
  skipDropin?: boolean;
  skipCrontab?: boolean;
  recoveryDeps?: RecoveryUnitDeps;
  readFileSync?: (path: string) => string;
  writeFileSync?: (path: string, content: string) => void;
  mkdirSync?: (path: string) => void;
  existsSync?: (path: string) => boolean;
  isSymlink?: (path: string) => boolean;
  execFileSync?: ExecFileFn;
  repairUnit?: typeof repairInstalledSystemdServiceUnit;
  installRecovery?: typeof installRecoveryUnits;
  enableLinger?: typeof enableSystemdUserLinger;
}

export interface EnsureLinuxDaemonKeepaliveResult {
  skipped: boolean;
  reason?: 'non-linux' | 'test-env' | 'scoped' | 'no-managed-unit' | 'service-disabled' | 'service-masked';
  unitRepaired: boolean;
  recoveryStatus: 'skipped' | 'disabled' | 'masked' | 'ok' | 'failed';
  lingerStatus: 'skipped' | 'already-enabled' | 'enabled' | 'failed';
  dropinStatus: 'skipped' | 'already-present' | 'installed' | 'failed';
  crontabStatus: 'skipped' | 'already-present' | 'updated' | 'failed';
}

function defaultDaemonEntryPath(): string | undefined {
  const argv1 = process.argv[1];
  if (argv1 && /\/dist\/src\/index\.js$/.test(argv1) && existsSync(argv1)) {
    return argv1;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidate = join(here, '..', 'index.js');
  if (/\/dist\/src\/index\.js$/.test(candidate) && existsSync(candidate)) {
    return candidate;
  }
  return undefined;
}

function isNoCrontabError(err: unknown): boolean {
  const detail = [
    (err as { stderr?: unknown } | null)?.stderr,
    (err as { message?: unknown } | null)?.message,
  ].map((part) => (Buffer.isBuffer(part) ? part.toString('utf8') : String(part ?? ''))).join('\n');
  return /no crontab for/i.test(detail);
}

function querySystemctlIsEnabled(execFile: ExecFileFn, unit: string): string {
  try {
    const out = execFile('systemctl', ['--user', 'is-enabled', unit], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    });
    return String(out ?? '').trim();
  } catch (err) {
    // `systemctl is-enabled` exits non-zero for `disabled`, `masked`, `masked-runtime`, etc.
    const stdout = (err as { stdout?: unknown } | null)?.stdout;
    return (Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '')).trim();
  }
}

function atomicWriteFile(path: string, content: string, mode = 0o644): void {
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    renameSync(tmpPath, path);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

export function ensureLinuxDaemonKeepalive(
  options: EnsureLinuxDaemonKeepaliveOptions = {},
): EnsureLinuxDaemonKeepaliveResult {
  const result: EnsureLinuxDaemonKeepaliveResult = {
    skipped: false,
    unitRepaired: false,
    recoveryStatus: 'skipped',
    lingerStatus: 'skipped',
    dropinStatus: 'skipped',
    crontabStatus: 'skipped',
  };

  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    return { ...result, skipped: true, reason: 'non-linux' };
  }

  const env = options.env ?? process.env;
  if (!options.allowInTest && (Boolean(env.VITEST) || env.NODE_ENV === 'test')) {
    return { ...result, skipped: true, reason: 'test-env' };
  }

  const service = resolvePosixDaemonServicePaths(env);
  if (service.scoped) {
    return { ...result, skipped: true, reason: 'scoped' };
  }

  const readFile = options.readFileSync ?? ((path: string) => readFileSync(path, 'utf8'));
  const fileExists = options.existsSync ?? ((path: string) => existsSync(path));
  const checkSymlink = options.isSymlink ?? ((path: string) => {
    try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
  });
  const execFile: ExecFileFn = options.execFileSync ?? ((file, args, opts) => execFileSync(file, args, opts));

  // Only backfill when an installed managed `imcodes.service` exists on disk.
  const unitPath = service.systemdUnitPath;
  if (!fileExists(unitPath) || checkSymlink(unitPath)) {
    return { ...result, skipped: true, reason: 'no-managed-unit' };
  }
  let unitContent: string;
  try {
    unitContent = readFile(unitPath);
  } catch {
    return { ...result, skipped: true, reason: 'no-managed-unit' };
  }
  if (!isManagedImcodesSystemdUnit(unitContent)) {
    return { ...result, skipped: true, reason: 'no-managed-unit' };
  }

  const serviceEnabled = querySystemctlIsEnabled(execFile, service.systemdUnitName);
  if (serviceEnabled === 'disabled') {
    return { ...result, skipped: true, reason: 'service-disabled' };
  }
  if (serviceEnabled === 'masked' || serviceEnabled === 'masked-runtime') {
    return { ...result, skipped: true, reason: 'service-masked' };
  }

  // Step A: Repair installed imcodes.service (Restart=always, RestartSec=5, OOMPolicy=continue, etc.).
  if (!options.skipUnitRepair) {
    try {
      const repair = (options.repairUnit ?? repairInstalledSystemdServiceUnit)({
        unitPath,
        env,
        platform,
        execDaemonReload: () => {
          execFile('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5_000 });
        },
      });
      result.unitRepaired = repair.changed;
    } catch {
      // Non-fatal.
    }
  }

  // Step B: Backfill/repair imcodes-recovery.service + imcodes-recovery.timer.
  if (!options.skipRecovery) {
    const unitDir = dirname(unitPath);
    const recoveryServicePath = join(unitDir, RECOVERY_SERVICE_UNIT);
    const recoveryTimerPath = join(unitDir, RECOVERY_TIMER_UNIT);
    const timerEnabled = fileExists(recoveryTimerPath)
      ? querySystemctlIsEnabled(execFile, RECOVERY_TIMER_UNIT)
      : '';
    const recoveryServiceEnabled = fileExists(recoveryServicePath)
      ? querySystemctlIsEnabled(execFile, RECOVERY_SERVICE_UNIT)
      : '';
    if (checkSymlink(recoveryServicePath) || checkSymlink(recoveryTimerPath)
      || timerEnabled === 'masked' || timerEnabled === 'masked-runtime'
      || recoveryServiceEnabled === 'masked' || recoveryServiceEnabled === 'masked-runtime') {
      result.recoveryStatus = 'masked';
    } else if (fileExists(recoveryTimerPath) && timerEnabled === 'disabled') {
      result.recoveryStatus = 'disabled';
    } else {
      const entryPath = options.entryPath ?? defaultDaemonEntryPath();
      const nodePath = options.nodePath ?? process.execPath;
      if (entryPath && nodePath) {
        try {
          (options.installRecovery ?? installRecoveryUnits)(
            renderRecoveryExecStart(nodePath, entryPath),
            options.recoveryDeps,
            { upgrade: true },
          );
          result.recoveryStatus = 'ok';
        } catch {
          result.recoveryStatus = 'failed';
        }
      } else {
        result.recoveryStatus = 'skipped';
      }
    }
  }

  // Resolve current user & uid for linger + user@<uid>.service drop-in.
  const uid = options.uid ?? (() => {
    try { return process.getuid?.(); } catch { return undefined; }
  })();
  const currentUser = options.user !== undefined
    ? options.user
    : resolveSystemdLingerUser({
      env,
      currentUsername: (() => {
        try { return userInfo().username; } catch { return null; }
      })(),
    });

  // Step C: Backfill `loginctl enable-linger` only when not already `yes`.
  if (!options.skipLinger && currentUser) {
    let lingerValue = '';
    try {
      lingerValue = String(execFile('loginctl', ['show-user', currentUser, '-p', 'Linger', '--value'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      }) ?? '').trim();
    } catch {
      lingerValue = '';
    }
    if (lingerValue === 'yes') {
      result.lingerStatus = 'already-enabled';
    } else {
      const linger = (options.enableLinger ?? enableSystemdUserLinger)({
        user: currentUser,
        env,
        execFileSync: execFile as unknown as typeof execFileSync,
      });
      result.lingerStatus = linger.ok ? 'enabled' : 'failed';
    }
  }

  // Step D: Outside-of-user@<uid>.service Layer 1 — system drop-in.
  if (!options.skipDropin && typeof uid === 'number' && Number.isInteger(uid) && uid >= 0) {
    const dropinDir = `/etc/systemd/system/user@${uid}.service.d`;
    const dropinPath = join(dropinDir, LINUX_USER_SERVICE_DROPIN_NAME);
    let existingDropin: string | null = null;
    try {
      existingDropin = readFile(dropinPath);
    } catch {
      existingDropin = null;
    }
    if (existingDropin === LINUX_USER_SERVICE_DROPIN_CONTENT) {
      result.dropinStatus = 'already-present';
    } else if (uid === 0) {
      try {
        (options.mkdirSync ?? ((path: string) => mkdirSync(path, { recursive: true })))(dropinDir);
        (options.writeFileSync ?? ((path: string, content: string) => atomicWriteFile(path, content, 0o644)))(
          dropinPath,
          LINUX_USER_SERVICE_DROPIN_CONTENT,
        );
        execFile('systemctl', ['daemon-reload'], { stdio: 'ignore', timeout: 5_000 });
        result.dropinStatus = 'installed';
      } catch {
        result.dropinStatus = 'failed';
      }
    } else {
      try {
        execFile(
          'sudo',
          [
            '-n',
            'sh',
            '-c',
            'mkdir -p "$1" && printf "%s" "$2" > "$3" && systemctl daemon-reload',
            'imcodes-keepalive-dropin',
            dropinDir,
            LINUX_USER_SERVICE_DROPIN_CONTENT,
            dropinPath,
          ],
          { stdio: 'ignore', timeout: 10_000 },
        );
        result.dropinStatus = 'installed';
      } catch {
        // Passwordless sudo unavailable (common for non-root users) — non-fatal.
        result.dropinStatus = 'failed';
      }
    }
  }

  // Step E: Outside-of-user@<uid>.service Layer 2 — non-root user crontab watchdog.
  if (!options.skipCrontab) {
    let existingCrontab: string | null = null;
    let canUpdateCrontab = false;
    try {
      existingCrontab = String(execFile('crontab', ['-l'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      }) ?? '');
      canUpdateCrontab = true;
    } catch (err) {
      if (isNoCrontabError(err)) {
        existingCrontab = '';
        canUpdateCrontab = true;
      } else {
        result.crontabStatus = 'failed';
      }
    }
    if (canUpdateCrontab) {
      const reconciled = reconcileKeepaliveCrontab(existingCrontab, LINUX_KEEPALIVE_CRON_LINE);
      if (!reconciled.changed) {
        result.crontabStatus = 'already-present';
      } else {
        try {
          execFile('crontab', ['-'], {
            input: reconciled.next,
            encoding: 'utf8',
            stdio: ['pipe', 'ignore', 'ignore'],
            timeout: 5_000,
          });
          result.crontabStatus = 'updated';
        } catch {
          result.crontabStatus = 'failed';
        }
      }
    }
  }

  return result;
}
