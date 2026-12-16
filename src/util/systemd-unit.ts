import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolvePosixDaemonServicePaths } from './posix-daemon-service.js';

/**
 * Single source of truth for the restart-authority fragments shared by the two
 * Linux unit templates (`bind-flow` and `setup-flow`). Keeping them here means a
 * bound can never be tightened in one installer and forgotten in the other.
 */

/** Window systemd measures start attempts over. */
export const SYSTEMD_START_LIMIT_INTERVAL_SEC = 300;

/** Maximum starts inside that window before systemd gives up and fails the unit. */
export const SYSTEMD_START_LIMIT_BURST = 5;

/**
 * Prevent systemd from killing the entire daemon cgroup (and every surviving
 * agent/tmux session inside it) when a single child process triggers an OOM kill.
 */
export const SYSTEMD_DAEMON_OOM_POLICY = 'OOMPolicy=continue';
export const SYSTEMD_DAEMON_KILL_MODE = 'KillMode=control-group';
export const SYSTEMD_DAEMON_TIMEOUT_STOP_SEC = 'TimeoutStopSec=45s';
export const SYSTEMD_DAEMON_SEND_SIGKILL = 'SendSIGKILL=yes';

const MANAGED_EXEC_START_RE = /^ExecStart=(?:"[^"]*[/\\]imcodes-launch\.sh"|[^\s]*[/\\]imcodes-launch\.sh|(?:"[^"]*[/\\]node[^"]*"|[^\s]*[/\\]?node[^\s]*)\s+(?:"[^"]*[/\\](?:imcodes|index\.js)"|[^\s]*[/\\](?:imcodes|index\.js))|(?:"[^"]*[/\\]imcodes"|[^\s]*[/\\]imcodes|imcodes))\s+start(?:\s+--foreground)?\s*$/;

const SERVICE_DIRECTIVE_RULES = [
  { prefix: 'KillMode=', line: SYSTEMD_DAEMON_KILL_MODE },
  { prefix: 'OOMPolicy=', line: SYSTEMD_DAEMON_OOM_POLICY },
  { prefix: 'TimeoutStopSec=', line: SYSTEMD_DAEMON_TIMEOUT_STOP_SEC },
  { prefix: 'SendSIGKILL=', line: SYSTEMD_DAEMON_SEND_SIGKILL },
] as const;

/** Extract raw lines belonging to the `[Service]` section (excluding the header). */
function getServiceSectionLines(lines: readonly string[]): string[] {
  const result: string[] = [];
  let inService = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      inService = trimmed === '[Service]';
      continue;
    }
    if (inService) {
      result.push(line);
    }
  }
  return result;
}

/**
 * Return true only when the unit defines a `[Service]` section whose `ExecStart=`
 * points to an IM.codes daemon launcher (never touching custom user launchers).
 */
export function isManagedImcodesSystemdUnit(content: string): boolean {
  const serviceLines = getServiceSectionLines(content.split(/\r?\n/));
  if (serviceLines.length === 0) return false;
  return serviceLines.some((line) => MANAGED_EXEC_START_RE.test(line.trim()));
}

export interface PatchSystemdServiceUnitOptions {
  /** Append `--foreground` to `ExecStart=... start` when missing. */
  ensureForeground?: boolean;
}

/**
 * Idempotently patch `[Service]` in a systemd unit file to enforce
 * `OOMPolicy=continue` and bounded shutdown directives (plus `--foreground`
 * when requested). Returns `content` unchanged if there is no `[Service]`
 * section, and preserves existing LF/CRLF line endings and non-`[Service]` sections.
 */
export function patchSystemdServiceUnit(
  content: string,
  options: PatchSystemdServiceUnitOptions = {},
): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const serviceHeaderIdx = lines.findIndex((line) => line.trim() === '[Service]');
  if (serviceHeaderIdx < 0) return content;

  const seen = new Set<string>();
  const output: string[] = [];
  let inService = false;

  const flushMissingIntoService = (): void => {
    const missing = SERVICE_DIRECTIVE_RULES
      .filter((rule) => !seen.has(rule.prefix))
      .map((rule) => rule.line);
    if (missing.length === 0) return;

    // Insert before any trailing blank lines in the `[Service]` block.
    let insertAt = output.length;
    while (insertAt > 0 && output[insertAt - 1].trim() === '') {
      insertAt--;
    }
    output.splice(insertAt, 0, ...missing);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      if (inService) {
        flushMissingIntoService();
      }
      inService = trimmed === '[Service]';
      output.push(rawLine);
      continue;
    }

    if (!inService) {
      output.push(rawLine);
      continue;
    }

    let line = rawLine;
    if (options.ensureForeground && /^ExecStart=.*\bstart\s*$/.test(line) && !/\s--foreground\s*$/.test(line)) {
      line = line.replace(/\s*$/, '') + ' --foreground';
    }

    const matchedRule = SERVICE_DIRECTIVE_RULES.find((rule) => trimmed.startsWith(rule.prefix));
    if (matchedRule) {
      if (seen.has(matchedRule.prefix)) {
        // Drop duplicate directive entries inside `[Service]`.
        continue;
      }
      seen.add(matchedRule.prefix);
      output.push(matchedRule.line);
      continue;
    }

    output.push(line);
  }

  if (inService) {
    flushMissingIntoService();
  }

  return output.join(eol);
}

export interface RepairSystemdServiceUnitOptions {
  unitPath?: string;
  ensureForeground?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execDaemonReload?: () => void;
}

export interface RepairSystemdServiceUnitResult {
  changed: boolean;
  reason: 'non-linux' | 'missing' | 'symlink' | 'not-file' | 'unmanaged' | 'unchanged' | 'patched';
  unitPath?: string;
}

/**
 * Safely repair an installed IM.codes Linux systemd user unit on disk.
 * Skips non-Linux platforms, missing files, symlinks, and unmanaged custom units.
 * Writes atomically and runs `systemctl --user daemon-reload` only when content changes;
 * never calls `systemctl restart`.
 */
export function repairInstalledSystemdServiceUnit(
  options: RepairSystemdServiceUnitOptions = {},
): RepairSystemdServiceUnitResult {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux') {
    return { changed: false, reason: 'non-linux' };
  }

  const unitPath = options.unitPath ?? resolvePosixDaemonServicePaths(options.env).systemdUnitPath;
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(unitPath);
  } catch {
    return { changed: false, reason: 'missing', unitPath };
  }

  if (stat.isSymbolicLink()) {
    return { changed: false, reason: 'symlink', unitPath };
  }
  if (!stat.isFile()) {
    return { changed: false, reason: 'not-file', unitPath };
  }

  const existing = readFileSync(unitPath, 'utf8');
  if (!isManagedImcodesSystemdUnit(existing)) {
    return { changed: false, reason: 'unmanaged', unitPath };
  }

  const patched = patchSystemdServiceUnit(existing, {
    ensureForeground: options.ensureForeground,
  });
  if (patched === existing) {
    return { changed: false, reason: 'unchanged', unitPath };
  }

  const tmpPath = `${unitPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tmpPath, patched, { encoding: 'utf8', mode: stat.mode & 0o777 });
    renameSync(tmpPath, unitPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }

  try {
    if (options.execDaemonReload) {
      options.execDaemonReload();
    } else {
      execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 5000 });
    }
  } catch {
    // Non-fatal when systemd user bus is unavailable (e.g. containers / chroot).
  }

  return { changed: true, reason: 'patched', unitPath };
}

/**
 * Bounded restart authority.
 *
 * `Restart=` on its own retries a launch that can never succeed — a missing
 * interpreter, a half-finished `npm install` — forever at `RestartSec` spacing.
 * systemd only honours these directives in `[Unit]`; placing them in `[Service]`
 * is silently ignored on systemd >= 230, which is why they are rendered as part
 * of the unit section rather than next to `Restart=`.
 */
export function renderSystemdStartLimitBlock(): string {
  return [
    `StartLimitIntervalSec=${SYSTEMD_START_LIMIT_INTERVAL_SEC}`,
    `StartLimitBurst=${SYSTEMD_START_LIMIT_BURST}`,
  ].join('\n');
}

/**
 * Terminal diagnostics for an unrecoverable launch.
 *
 * `SERVICE_RESULT`, `EXIT_CODE` and `EXIT_STATUS` are exported by systemd to
 * `ExecStopPost` only, so the give-up that follows a start-limit trip leaves an
 * actionable record instead of silence.
 *
 * `%` is a systemd specifier prefix in unit files (`%s` = the user's shell), so
 * printf's conversions must be written `%%s`; unescaped, every field logged as
 * the login shell (e.g. "result=/usr/bin/fish exit=/usr/bin/fish/...").
 *
 * systemd also expands `${VAR}`/`$VAR` in Exec lines itself, so the shell's own `${IMCODES_HOME:-$HOME/.imcodes}` (the log
 * lives in the state directory of a scoped daemon too) is written with `$$`.
 */
export function renderSystemdTerminalDiagnostics(): string {
  return 'ExecStopPost=/bin/sh -c \'printf "[imcodes] unit stopped result=%%s exit=%%s/%%s at %%s\\n"'
    + ' "$SERVICE_RESULT" "$EXIT_CODE" "$EXIT_STATUS" "$(date -Is)"'
    + ' >> "$${IMCODES_HOME:-$$HOME/.imcodes}/daemon-service.log" 2>/dev/null || true\'';
}

/**
 * Upper bound on start attempts for a launch that always fails immediately.
 *
 * Once `SYSTEMD_START_LIMIT_BURST` starts occur within
 * `SYSTEMD_START_LIMIT_INTERVAL_SEC`, systemd fails the unit and stops retrying,
 * so the total is the burst itself rather than a per-day rate.
 */
export function boundedStartAttempts(): number {
  return SYSTEMD_START_LIMIT_BURST;
}

/** Attempts an unbounded `Restart=`/`RestartSec=` pair would make in 24h. */
export function unboundedStartAttemptsPerDay(restartSec: number): number {
  return Math.floor(86_400 / restartSec);
}

/** Unit names for the shipped external recovery trigger. */
export const RECOVERY_SERVICE_UNIT = 'imcodes-recovery.service';
export const RECOVERY_TIMER_UNIT = 'imcodes-recovery.timer';

/** Spacing between recovery checks. Deliberately coarse: the check exists to
 *  break a wedged unit, not to sample health, and the recovery itself is
 *  additionally rate-limited by its own persisted stamp. */
export const RECOVERY_CHECK_INTERVAL_SEC = 120;

/** Delay before the first post-boot check, so a normal boot settles first. */
export const RECOVERY_CHECK_BOOT_DELAY_SEC = 90;

function renderSystemdExecArgument(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value) && !value.includes('%')) return value;
  // systemd expands percent specifiers even inside quotes. Doubling percent and
  // using its C-style quoted argument grammar preserves paths byte-for-byte.
  return JSON.stringify(value.replace(/%/g, '%%'));
}

/**
 * ExecStart for the recovery check.
 *
 * Deliberately invokes node against the daemon entry directly rather than the
 * self-healing launcher: the launcher may reinstall dependencies, which is the
 * right behaviour for a long-lived daemon and the wrong behaviour for a short
 * diagnostic that runs every couple of minutes.
 */
export function renderRecoveryExecStart(node: string, entry: string): string {
  return `${renderSystemdExecArgument(node)} ${renderSystemdExecArgument(entry)} recover-service`;
}

/**
 * The oneshot unit that performs one bounded recovery attempt.
 *
 * It is intentionally a separate unit from `imcodes.service`: a process inside
 * the wedged service's own cgroup cannot be the thing that tears that cgroup
 * down, and a zombie main process cannot execute its own recovery code.
 */
export function renderRecoveryService(execStart: string): string {
  return `[Unit]
Description=IM.codes daemon false-active recovery check
${renderSystemdStartLimitBlock()}

[Service]
Type=oneshot
ExecStart=${execStart}
${renderSystemdTerminalDiagnostics()}
`;
}

/** The timer that drives the oneshot check. */
export function renderRecoveryTimer(): string {
  return `[Unit]
Description=IM.codes daemon false-active recovery check timer

[Timer]
OnBootSec=${RECOVERY_CHECK_BOOT_DELAY_SEC}
OnUnitActiveSec=${RECOVERY_CHECK_INTERVAL_SEC}
AccuracySec=30
Unit=${RECOVERY_SERVICE_UNIT}

[Install]
WantedBy=timers.target
`;
}
