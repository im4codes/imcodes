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
export const SYSTEMD_DAEMON_RESTART = 'Restart=always';
export const SYSTEMD_DAEMON_RESTART_SEC = 'RestartSec=5';
export const SYSTEMD_DAEMON_OOM_POLICY = 'OOMPolicy=continue';
export const SYSTEMD_DAEMON_KILL_MODE = 'KillMode=control-group';
export const SYSTEMD_DAEMON_TIMEOUT_STOP_SEC = 'TimeoutStopSec=45s';
export const SYSTEMD_DAEMON_SEND_SIGKILL = 'SendSIGKILL=yes';

const TRUSTED_DESCRIPTION_RE = /^(?:IM\.codes(?:\s+Coding)?\s+Daemon(?:\s+\([^)]+\))?|imcodes)$/i;
const LAUNCHER_OR_CLI_EXEC_RE = /^("([^"]+)"|(\S+))\s+start(?:\s+--foreground)?$/;
const NODE_EXEC_RE = /^("([^"]+)"|(\S+))\s+("([^"]+)"|(\S+))\s+start(?:\s+--foreground)?$/;

const SERVICE_DIRECTIVE_RULES = [
  { key: 'Restart', line: SYSTEMD_DAEMON_RESTART },
  { key: 'RestartSec', line: SYSTEMD_DAEMON_RESTART_SEC },
  { key: 'KillMode', line: SYSTEMD_DAEMON_KILL_MODE },
  { key: 'OOMPolicy', line: SYSTEMD_DAEMON_OOM_POLICY },
  { key: 'TimeoutStopSec', line: SYSTEMD_DAEMON_TIMEOUT_STOP_SEC },
  { key: 'SendSIGKILL', line: SYSTEMD_DAEMON_SEND_SIGKILL },
] as const;

function parseSystemdKeyValue(trimmedLine: string): { key: string; value: string } | null {
  if (!trimmedLine || trimmedLine.startsWith('#') || trimmedLine.startsWith(';')) return null;
  const m = trimmedLine.match(/^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*)$/);
  if (!m) return null;
  return { key: m[1], value: m[2].trim() };
}

function isManagedImcodesExecStartValue(value: string, trustedDescription: boolean): boolean {
  if (!value) return false;
  const twoToken = value.match(LAUNCHER_OR_CLI_EXEC_RE);
  if (twoToken) {
    const prog = twoToken[2] ?? twoToken[3];
    return /(?:^|[/\\])imcodes-launch\.sh$/i.test(prog) || /(?:^|[/\\])imcodes$/i.test(prog);
  }
  const threeToken = value.match(NODE_EXEC_RE);
  if (!threeToken) return false;
  const bin = threeToken[2] ?? threeToken[3];
  const script = threeToken[5] ?? threeToken[6];
  if (!/(?:^|[/\\])node[^/\\]*$/i.test(bin)) return false;
  if (/(?:^|[/\\])(?:\.imcodes|imcodes(?:-[^/\\]+)?)[/\\].*(?:index\.js|imcodes(?:\.js)?)$|(?:^|[/\\])imcodes(?:\.js)?$/i.test(script)) {
    return true;
  }
  return trustedDescription && /(?:^|[/\\])dist[/\\]src[/\\]index\.js$/i.test(script);
}

/**
 * Return true only when the unit defines a `[Service]` section whose active `ExecStart`
 * points to an IM.codes daemon launcher (and any `[Unit]` `Description` is trusted).
 * Rejects generic custom Node entrypoints such as `node /srv/custom/index.js start`.
 */
export function isManagedImcodesSystemdUnit(content: string): boolean {
  let section = '';
  let hasServiceSection = false;
  let lastDescription: string | undefined;
  let lastType: string | undefined;
  let lastExecStart: string | undefined;
  let execStartCount = 0;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1];
      if (section === 'Service') hasServiceSection = true;
      continue;
    }
    const kv = parseSystemdKeyValue(trimmed);
    if (!kv) continue;
    if (section === 'Unit' && kv.key === 'Description') {
      lastDescription = kv.value;
    } else if (section === 'Service' && kv.key === 'Type') {
      lastType = kv.value;
    } else if (section === 'Service' && kv.key === 'ExecStart') {
      execStartCount++;
      lastExecStart = kv.value;
    }
  }

  if (!hasServiceSection || execStartCount !== 1 || lastExecStart === undefined) return false;
  if (lastType !== undefined && lastType.toLowerCase() !== 'simple') return false;
  const trustedDescription = lastDescription !== undefined && TRUSTED_DESCRIPTION_RE.test(lastDescription);
  if (lastDescription !== undefined && !trustedDescription) return false;
  return isManagedImcodesExecStartValue(lastExecStart, trustedDescription);
}

export interface PatchSystemdServiceUnitOptions {
  /** Append `--foreground` to `ExecStart=... start` when missing. */
  ensureForeground?: boolean;
}

/**
 * Idempotently patch `[Service]` in a systemd unit file to enforce
 * `OOMPolicy=continue` and bounded shutdown directives (plus `--foreground`
 * when requested). Recognizes optional INI whitespace around `=`, drops shadowed
 * duplicate assignments inside `[Service]` so a later `OOMPolicy = stop` cannot
 * win, preserves LF/CRLF line endings, and never modifies non-`[Service]` sections.
 */
export function patchSystemdServiceUnit(
  content: string,
  options: PatchSystemdServiceUnitOptions = {},
): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const hasServiceSection = lines.some((line) => line.trim() === '[Service]');
  if (!hasServiceSection) return content;

  const seen = new Set<string>();
  const output: string[] = [];
  let inService = false;

  const flushMissingIntoService = (): void => {
    const missing = SERVICE_DIRECTIVE_RULES
      .filter((rule) => !seen.has(rule.key))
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
    if (/^\[[^\]]+\]$/.test(trimmed)) {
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

    const kv = parseSystemdKeyValue(trimmed);
    if (!kv) {
      output.push(rawLine);
      continue;
    }

    if (kv.key === 'ExecStart') {
      if (options.ensureForeground && /\bstart$/.test(kv.value) && !/\s--foreground$/.test(kv.value)) {
        output.push(`ExecStart=${kv.value} --foreground`);
      } else {
        output.push(rawLine);
      }
      continue;
    }

    const matchedRule = SERVICE_DIRECTIVE_RULES.find((rule) => rule.key === kv.key);
    if (matchedRule) {
      if (seen.has(matchedRule.key)) {
        // Drop duplicate/shadowing directive entries inside `[Service]`.
        continue;
      }
      seen.add(matchedRule.key);
      output.push(matchedRule.line);
      continue;
    }

    output.push(rawLine);
  }

  if (inService) {
    flushMissingIntoService();
  }

  return output.join(eol);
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
