import {
  defaultRemoteExecShellForOs,
  REMOTE_EXEC_MAX_TIMEOUT_MS,
  REMOTE_EXEC_MIN_TIMEOUT_MS,
  REMOTE_EXEC_SHELLS,
  type RemoteExecShell,
} from '../../shared/remote-exec.js';
import { classifyMachineTarget } from '../../shared/machine-reference.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { quoteShellArg, shellQuote } from '../util/shell-quote.js';
import {
  classifyAuthorityDenial,
  formatAllowlistedDiagnosticCode,
  formatRemoteControlGuidanceMessage,
  MachineControlPlaneError,
} from '../daemon/machine-exec-client.js';
import { createDaemonMachineToolDeps, loadDaemonCredential, type DaemonCredential } from '../daemon/machine-mcp-deps.js';
import {
  createSessionSharedMachineAuthorityLoader,
  createSessionSharedMachineAuthorityRefresher,
  type RefreshSharedMachineAuthorityFn,
} from '../daemon/shared-machine-authority.js';
import type { MachineSummaryForTool, MachineToolDeps } from '../daemon/memory-mcp-tools.js';

export type MachineExecCliDeps = Pick<
  MachineToolDeps,
  'listMachines' | 'execRemote' | 'execRemoteList' | 'execRemoteStop'
>;

export interface MachineExecCliOptions {
  env?: Record<string, string | undefined>;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  readStdin?: () => Promise<string>;
  signal?: AbortSignal;
  createMachineDeps?: (params: {
    homeDir?: string;
    env: Record<string, string | undefined>;
  }) => MachineExecCliDeps;
  loadCredential?: (options?: {
    homeDir?: string;
    env?: Record<string, string | undefined>;
  }) => Promise<DaemonCredential | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
}

export interface MachineExecCliResult {
  exitCode: number;
}

const MACHINES_USAGE = [
  'Usage: imcodes machines [options]',
  '',
  'List controllable IM.codes controlled nodes (no LLM involvement).',
  '',
  'Options:',
  '  --offline      Include offline machines',
  '  --json         Output JSON result on stdout',
  '  --home <dir>   Override IM.codes state directory for server.json',
  '  -h, --help     Display help for command',
  '',
].join('\n');

const EXEC_USAGE = [
  'Usage: imcodes exec <machine> [options] [--] [command...]',
  '',
  'Run a one-shot command or manage active exec workloads on a CLI-enabled controlled node.',
  'Use `--` before remote commands containing flags (e.g. `imcodes exec <nodeId> -- ls -la /tmp`).',
  '',
  'Options:',
  `  --shell <shell>    Shell (${REMOTE_EXEC_SHELLS.join('|')})`,
  `  --timeout <ms>     Timeout in ms (${REMOTE_EXEC_MIN_TIMEOUT_MS}..${REMOTE_EXEC_MAX_TIMEOUT_MS})`,
  '  --stdin            Read command text from stdin',
  '  --list-workloads   List active exec workloads on the target node',
  '  --stop <workload>  Stop a specific workload on the target node',
  '  --stop-all         Stop all active workloads on the target node',
  '  --json             Output one JSON object on stdout (disables live chunk streaming)',
  '  --home <dir>       Override IM.codes state directory for server.json',
  '  -h, --help         Display help for command',
  '',
].join('\n');

function resolveDefaultIo(options: MachineExecCliOptions) {
  return {
    env: options.env ?? process.env,
    stdout: options.stdout ?? ((chunk: string) => { process.stdout.write(chunk); }),
    stderr: options.stderr ?? ((chunk: string) => { process.stderr.write(chunk); }),
    readStdin: options.readStdin ?? defaultReadStdin,
  };
}

async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function resolveMachineDeps(
  options: MachineExecCliOptions,
  params: { homeDir?: string; env: Record<string, string | undefined> },
): MachineExecCliDeps {
  if (options.createMachineDeps) {
    return options.createMachineDeps(params);
  }
  const loadCredential = options.loadCredential
    ? () => options.loadCredential!({ homeDir: params.homeDir, env: params.env })
    : () => loadDaemonCredential({ homeDir: params.homeDir, env: params.env });
  // Always keep shared-machine authority enforcement active even when --home is passed.
  const loadSharedMachineAuthority = options.loadSharedMachineAuthority
    ?? createSessionSharedMachineAuthorityLoader({ env: params.env as NodeJS.ProcessEnv });
  const refreshSharedMachineAuthority = options.refreshSharedMachineAuthority
    ?? createSessionSharedMachineAuthorityRefresher({ env: params.env as NodeJS.ProcessEnv });
  return createDaemonMachineToolDeps({
    loadCredential,
    loadSharedMachineAuthority,
    refreshSharedMachineAuthority,
  });
}

function normalizeRemoteExitCode(exitCode: number | null | undefined, ok: boolean | undefined): number {
  if (exitCode === 0) return 0;
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) {
    const truncated = Math.trunc(exitCode);
    if (truncated >= 1 && truncated <= 255) return truncated;
    return 1;
  }
  return ok ? 0 : 1;
}

function formatError(
  stderr: (chunk: string) => void,
  stdout: (chunk: string) => void,
  json: boolean,
  reason: MCPErrorReason,
  error: string,
  exitCode = 1,
): MachineExecCliResult {
  if (json) {
    stdout(`${JSON.stringify({ ok: false, reason, error })}\n`);
  } else {
    stderr(`[imcodes] ${error}\n`);
  }
  return { exitCode };
}

function readOptionValue(
  args: string[],
  index: number,
  flagName: string,
  inlineValue: string | undefined,
): { ok: true; value: string; nextIndex: number } | { ok: false; error: string } {
  if (inlineValue !== undefined) {
    if (!inlineValue.length) return { ok: false, error: `missing value for ${flagName}` };
    return { ok: true, value: inlineValue, nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined) {
    return { ok: false, error: `missing value for ${flagName}` };
  }
  return { ok: true, value: next, nextIndex: index + 1 };
}

function formatMachinesTable(machines: readonly MachineSummaryForTool[]): string {
  if (machines.length === 0) return 'No controllable machines found.\n';
  const rows = machines.map((m) => [
    m.name,
    m.displayName || '-',
    m.os || '-',
    m.online ? 'online' : 'offline',
    m.execEnabled ? 'exec:on' : 'exec:off',
    m.controlMode || '-',
  ]);
  const headers = ['NODE_ID', 'NAME', 'OS', 'STATUS', 'EXEC', 'MODE'];
  const allRows = [headers, ...rows];
  const widths = headers.map((_, col) => Math.max(...allRows.map((row) => row[col]!.length)));
  return allRows
    .map((row) => row.map((cell, col) => (col === widths.length - 1 ? cell : cell.padEnd(widths[col]!))).join('  '))
    .join('\n') + '\n';
}

function mapControlPlaneError(err: unknown): { reason: MCPErrorReason; error: string } {
  if (err instanceof MachineControlPlaneError) {
    const classification = classifyAuthorityDenial(err);
    const code = formatAllowlistedDiagnosticCode(err.details) ?? err.kind;
    const reason = err.kind === 'unbound'
      ? MCP_ERROR_REASONS.FEATURE_DISABLED
      : MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE;
    const error = err.kind === 'unbound'
      ? err.message
      : formatRemoteControlGuidanceMessage(`machine control plane: ${code}`, {
          reason: err.details?.serverReason,
          error: err.details?.serverError,
          status: err.details?.status,
          kind: err.kind,
          classification,
          postDispatch: false,
        });
    return { reason, error };
  }
  return {
    reason: MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE,
    error: err instanceof Error ? err.message : String(err),
  };
}

/**
 * Format positional command tokens for the target shell.
 * - Single token (e.g. `imcodes exec <id> "ls -la | wc -l"`): kept verbatim as shell script text.
 * - Multiple tokens (e.g. `imcodes exec <id> -- grep -rn "two words" ""`): quoted per target
 *   shell so argv boundaries (spaces, empty strings, quotes, metacharacters) are preserved.
 */
export function formatRemoteCommandForShell(
  parts: readonly string[],
  shell: RemoteExecShell,
): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0]!;

  if (shell === 'powershell') {
    const quotePs = (value: string): string => `'${value.replace(/'/g, "''")}'`;
    const formatPsArg = (value: string): string => (
      /^[A-Za-z0-9_./:=,@+-]+$/.test(value) ? value : quotePs(value)
    );
    const cmd0 = parts[0]!;
    const head = /^[A-Za-z0-9_.-]+$/.test(cmd0) ? cmd0 : `& ${quotePs(cmd0)}`;
    const tail = parts.slice(1).map(formatPsArg);
    return [head, ...tail].join(' ');
  }

  if (shell === 'cmd') {
    return parts
      .map((part) => (/^[A-Za-z0-9_./:=,@+-]+$/.test(part) ? part : quoteShellArg(part, 'win32')))
      .join(' ');
  }

  // POSIX sh / bash
  return parts
    .map((part) => (/^[A-Za-z0-9_./:=,@%+-]+$/.test(part) ? part : shellQuote(part)))
    .join(' ');
}

export async function runMachinesCli(
  argv: string[],
  options: MachineExecCliOptions = {},
): Promise<MachineExecCliResult> {
  const { env, stdout, stderr } = resolveDefaultIo(options);
  let includeOffline = false;
  let json = false;
  let help = false;
  let homeDir: string | undefined;
  let firstError: string | undefined;
  const recordError = (msg: string): void => {
    if (firstError === undefined) firstError = msg;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--offline') {
      includeOffline = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--home' || arg.startsWith('--home=')) {
      const inline = arg.startsWith('--home=') ? arg.slice('--home='.length) : undefined;
      const parsed = readOptionValue(argv, i, '--home', inline);
      if (!parsed.ok) {
        recordError(parsed.error);
        continue;
      }
      homeDir = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    recordError(`unknown option or argument: ${arg}`);
  }

  if (firstError !== undefined) {
    return formatError(stderr, stdout, json, MCP_ERROR_REASONS.VALIDATION_FAILED, firstError, 1);
  }
  if (help) {
    stdout(MACHINES_USAGE);
    return { exitCode: 0 };
  }

  const deps = resolveMachineDeps(options, { homeDir, env });
  try {
    const machines = await deps.listMachines({
      includeOffline,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (json) {
      stdout(`${JSON.stringify({ ok: true, machines })}\n`);
    } else {
      stdout(formatMachinesTable(machines));
    }
    return { exitCode: 0 };
  } catch (err) {
    const mapped = mapControlPlaneError(err);
    return formatError(stderr, stdout, json, mapped.reason, mapped.error, 1);
  }
}

interface ParsedExecArgs {
  help?: boolean;
  machine?: string;
  shell?: RemoteExecShell;
  timeoutMs?: number;
  useStdin: boolean;
  listWorkloads: boolean;
  stopWorkload?: string;
  stopAll: boolean;
  json: boolean;
  homeDir?: string;
  commandParts: string[];
}

function parseExecArgs(argv: string[]): { ok: true; value: ParsedExecArgs } | { ok: false; json: boolean; error: string } {
  const dashDashIdx = argv.indexOf('--');
  const beforeDash = dashDashIdx >= 0 ? argv.slice(0, dashDashIdx) : argv;
  const afterDash = dashDashIdx >= 0 ? argv.slice(dashDashIdx + 1) : [];

  const parsed: ParsedExecArgs = {
    useStdin: false,
    listWorkloads: false,
    stopAll: false,
    json: false,
    commandParts: [],
  };

  let firstError: string | undefined;
  const recordError = (msg: string): void => {
    if (firstError === undefined) firstError = msg;
  };

  for (let i = 0; i < beforeDash.length; i += 1) {
    const arg = beforeDash[i]!;

    // Once command positional tokens have started, pass all remaining tokens verbatim.
    if (parsed.commandParts.length > 0) {
      parsed.commandParts.push(arg);
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
      continue;
    }
    if (arg === '--json') {
      parsed.json = true;
      continue;
    }
    if (arg === '--stdin') {
      parsed.useStdin = true;
      continue;
    }
    if (arg === '--list-workloads') {
      parsed.listWorkloads = true;
      continue;
    }
    if (arg === '--stop-all') {
      parsed.stopAll = true;
      continue;
    }
    if (arg === '--home' || arg.startsWith('--home=')) {
      const inline = arg.startsWith('--home=') ? arg.slice('--home='.length) : undefined;
      const val = readOptionValue(beforeDash, i, '--home', inline);
      if (!val.ok) {
        recordError(val.error);
        continue;
      }
      parsed.homeDir = val.value;
      i = val.nextIndex;
      continue;
    }
    if (arg === '--shell' || arg.startsWith('--shell=')) {
      const inline = arg.startsWith('--shell=') ? arg.slice('--shell='.length) : undefined;
      const val = readOptionValue(beforeDash, i, '--shell', inline);
      if (!val.ok) {
        recordError(val.error);
        continue;
      }
      if (!(REMOTE_EXEC_SHELLS as readonly string[]).includes(val.value)) {
        recordError(`invalid --shell "${val.value}" (expected one of: ${REMOTE_EXEC_SHELLS.join(', ')})`);
      } else {
        parsed.shell = val.value as RemoteExecShell;
      }
      i = val.nextIndex;
      continue;
    }
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const inline = arg.startsWith('--timeout=') ? arg.slice('--timeout='.length) : undefined;
      const val = readOptionValue(beforeDash, i, '--timeout', inline);
      if (!val.ok) {
        recordError(val.error);
        continue;
      }
      if (!/^\d+$/.test(val.value)) {
        recordError(`invalid --timeout "${val.value}" (expected integer ms between ${REMOTE_EXEC_MIN_TIMEOUT_MS} and ${REMOTE_EXEC_MAX_TIMEOUT_MS})`);
      } else {
        const timeoutMs = Number(val.value);
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < REMOTE_EXEC_MIN_TIMEOUT_MS || timeoutMs > REMOTE_EXEC_MAX_TIMEOUT_MS) {
          recordError(`invalid --timeout "${val.value}" (expected integer ms between ${REMOTE_EXEC_MIN_TIMEOUT_MS} and ${REMOTE_EXEC_MAX_TIMEOUT_MS})`);
        } else {
          parsed.timeoutMs = timeoutMs;
        }
      }
      i = val.nextIndex;
      continue;
    }
    if (arg === '--stop' || arg.startsWith('--stop=')) {
      const inline = arg.startsWith('--stop=') ? arg.slice('--stop='.length) : undefined;
      const val = readOptionValue(beforeDash, i, '--stop', inline);
      if (!val.ok) {
        recordError(val.error);
        continue;
      }
      if (!val.value.trim()) {
        recordError('missing workload id for --stop');
      } else {
        parsed.stopWorkload = val.value.trim();
      }
      i = val.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      recordError(`unknown option: ${arg}`);
      continue;
    }
    if (!parsed.machine) {
      parsed.machine = arg;
      continue;
    }
    parsed.commandParts.push(arg);
  }

  if (afterDash.length > 0) {
    parsed.commandParts.push(...afterDash);
  }

  if (firstError !== undefined) {
    return { ok: false, json: parsed.json, error: firstError };
  }

  return { ok: true, value: parsed };
}

export async function runMachineExecCli(
  argv: string[],
  options: MachineExecCliOptions = {},
): Promise<MachineExecCliResult> {
  const { env, stdout, stderr, readStdin } = resolveDefaultIo(options);
  const parsedResult = parseExecArgs(argv);
  if (!parsedResult.ok) {
    return formatError(stderr, stdout, parsedResult.json, MCP_ERROR_REASONS.VALIDATION_FAILED, parsedResult.error, 1);
  }
  const parsed = parsedResult.value;
  if (parsed.help) {
    stdout(EXEC_USAGE);
    return { exitCode: 0 };
  }
  if (!parsed.machine) {
    return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.VALIDATION_FAILED, 'missing <machine> argument', 1);
  }

  const hasStop = parsed.stopWorkload !== undefined || parsed.stopAll;
  const hasCommandPositional = parsed.commandParts.length > 0;
  if (parsed.stopWorkload !== undefined && parsed.stopAll) {
    return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.VALIDATION_FAILED, '--stop and --stop-all are mutually exclusive', 1);
  }
  if (parsed.listWorkloads && (hasStop || parsed.useStdin || hasCommandPositional)) {
    return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.VALIDATION_FAILED, '--list-workloads cannot be combined with command, --stdin, --stop, or --stop-all', 1);
  }
  if (hasStop && (parsed.useStdin || hasCommandPositional)) {
    return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.VALIDATION_FAILED, '--stop/--stop-all cannot be combined with command or --stdin', 1);
  }
  if (parsed.useStdin && hasCommandPositional) {
    return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.VALIDATION_FAILED, '--stdin cannot be combined with positional command arguments', 1);
  }

  const deps = resolveMachineDeps(options, { homeDir: parsed.homeDir, env });

  if (parsed.listWorkloads) {
    if (!deps.execRemoteList) {
      return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.FEATURE_DISABLED, 'exec workload listing is unavailable', 1);
    }
    try {
      const res = await deps.execRemoteList({
        machine: parsed.machine,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok) {
        return formatError(stderr, stdout, parsed.json, res.reason, res.error || res.reason, 1);
      }
      if (parsed.json) {
        stdout(`${JSON.stringify(res)}\n`);
      } else if (res.workloads.length === 0) {
        stdout('No active workloads.\n');
      } else {
        for (const w of res.workloads) {
          stdout(`${w.id}\t${w.state}\t${w.shell ?? '-'}\t${w.pid ?? '-'}\t${w.commandPreview}\n`);
        }
      }
      return { exitCode: 0 };
    } catch (err) {
      const mapped = mapControlPlaneError(err);
      return formatError(stderr, stdout, parsed.json, mapped.reason, mapped.error, 1);
    }
  }

  if (hasStop) {
    if (!deps.execRemoteStop) {
      return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.FEATURE_DISABLED, 'exec workload stopping is unavailable', 1);
    }
    try {
      const res = await deps.execRemoteStop({
        machine: parsed.machine,
        ...(parsed.stopWorkload !== undefined ? { workload: parsed.stopWorkload } : {}),
        ...(parsed.stopAll ? { all: true } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok) {
        return formatError(stderr, stdout, parsed.json, res.reason, res.error || res.reason, 1);
      }
      if (parsed.json) {
        stdout(`${JSON.stringify(res)}\n`);
      } else {
        stdout(`stopped: ${res.stopped.length > 0 ? res.stopped.join(', ') : '(none)'}\n`);
        if (res.notFound.length > 0) {
          stdout(`not found: ${res.notFound.join(', ')}\n`);
        }
      }
      return { exitCode: 0 };
    } catch (err) {
      const mapped = mapControlPlaneError(err);
      return formatError(stderr, stdout, parsed.json, mapped.reason, mapped.error, 1);
    }
  }

  let effectiveShell = parsed.shell;
  let command = '';
  if (parsed.useStdin) {
    command = await readStdin();
    if (!command.trim()) {
      return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.VALIDATION_FAILED, 'missing command (pass [command...] or --stdin)', 1);
    }
  } else {
    if (parsed.commandParts.length === 0 || (parsed.commandParts.length === 1 && !parsed.commandParts[0]!.trim())) {
      return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.VALIDATION_FAILED, 'missing command (pass [command...] or --stdin)', 1);
    }
    if (parsed.commandParts.length > 1 && !parsed.commandParts[0]!.trim()) {
      return formatError(stderr, stdout, parsed.json, MCP_ERROR_REASONS.VALIDATION_FAILED, 'command executable cannot be empty', 1);
    }
    if (!effectiveShell && parsed.commandParts.length > 1) {
      try {
        const machines = await deps.listMachines({
          includeOffline: true,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const target = classifyMachineTarget(parsed.machine);
        const matches = target?.kind === 'node_id'
          ? machines.filter((m) => m.name === target.value)
          : [];
        if (matches.length === 1) {
          effectiveShell = defaultRemoteExecShellForOs(matches[0]!.os);
        }
      } catch (err) {
        const mapped = mapControlPlaneError(err);
        return formatError(stderr, stdout, parsed.json, mapped.reason, mapped.error, 1);
      }
    }
    command = formatRemoteCommandForShell(parsed.commandParts, effectiveShell ?? 'sh');
  }

  let streamedStdout = false;
  let streamedStderr = false;
  try {
    const result = await deps.execRemote({
      machine: parsed.machine,
      command,
      ...(effectiveShell ? { shell: effectiveShell } : {}),
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(!parsed.json
        ? {
            onOutput: (chunk) => {
              if (chunk.stream === 'stdout') {
                streamedStdout = true;
                stdout(chunk.chunk);
              } else {
                streamedStderr = true;
                stderr(chunk.chunk);
              }
            },
          }
        : {}),
    });

    if (result.outcome === 'completed') {
      const exitCode = normalizeRemoteExitCode(result.exitCode, result.ok);
      if (parsed.json) {
        stdout(`${JSON.stringify({ ...result, exitCode: result.exitCode ?? (result.ok ? 0 : null) })}\n`);
      } else {
        if (!streamedStdout && result.stdout) stdout(result.stdout);
        if (!streamedStderr && result.stderr) stderr(result.stderr);
        if (result.truncated) stderr('[imcodes exec] warning: output truncated\n');
      }
      return { exitCode };
    }

    if (result.outcome === 'node_timeout') {
      if (parsed.json) {
        stdout(`${JSON.stringify(result)}\n`);
      } else {
        if (!streamedStdout && result.stdout) stdout(result.stdout);
        if (!streamedStderr && result.stderr) stderr(result.stderr);
        stderr(`[imcodes exec] timed out${result.error ? `: ${result.error}` : ''}\n`);
      }
      return { exitCode: 124 };
    }

    if (result.outcome === 'dispatched_no_result') {
      if (parsed.json) {
        stdout(`${JSON.stringify(result)}\n`);
      } else {
        if (!streamedStdout && result.stdout) stdout(result.stdout);
        if (!streamedStderr && result.stderr) stderr(result.stderr);
        stderr(`[imcodes exec] indeterminate result (command may have run)${result.diagnostic || result.error ? `: ${result.diagnostic || result.error}` : ''}\n`);
      }
      return { exitCode: 125 };
    }

    // not_dispatched / spawn_error
    if (parsed.json) {
      stdout(`${JSON.stringify(result)}\n`);
    } else {
      if (!streamedStdout && result.stdout) stdout(result.stdout);
      if (!streamedStderr && result.stderr) stderr(result.stderr);
      stderr(`[imcodes exec] ${result.error || result.diagnostic || result.reason || result.outcome}\n`);
    }
    return { exitCode: 1 };
  } catch (err) {
    const mapped = mapControlPlaneError(err);
    return formatError(stderr, stdout, parsed.json, mapped.reason, mapped.error, 1);
  }
}
