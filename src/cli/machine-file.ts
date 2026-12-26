import {
  FILE_TRANSFER_PATH_MAX_BYTES,
} from '../../shared/transport/file-transfer.js';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import { loadCloudDocsDaemonCredential } from '../daemon/cloud-docs-mcp-deps.js';
import {
  createDaemonMachineToolDeps,
  type DaemonCredential,
} from '../daemon/machine-mcp-deps.js';
import {
  createSessionSharedMachineAuthorityLoader,
  createSessionSharedMachineAuthorityRefresher,
  type RefreshSharedMachineAuthorityFn,
} from '../daemon/shared-machine-authority.js';

export interface MachineFileCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface MachineFileCliDeps {
  createMachineDeps?: typeof createDaemonMachineToolDeps;
  loadCredential?: (homeDir?: string) => Promise<DaemonCredential | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

const USAGE = [
  'Usage:',
  '  imcodes file send <machine> <sourcePath> [--home <dir>] [--json]',
  '  imcodes file fetch <machine> <remotePath> <destinationPath> [--overwrite] [--home <dir>] [--json]',
  '  imcodes file --help',
  '',
  'Transfer files to/from controlled nodes via the IM.codes control plane (direct P2P or relay).',
  '',
  'Options:',
  '  --overwrite   Allow overwriting an existing local destination file (fetch only)',
  '  --home <dir>  Read server.json from a scoped IM.codes state directory',
  '  --json        Emit structured JSON output',
  '  -h, --help    Show this help message',
].join('\n') + '\n';

type ParsedCommand =
  | { kind: 'help' }
  | {
    kind: 'send';
    machine: string;
    sourcePath: string;
    home?: string;
    json: boolean;
  }
  | {
    kind: 'fetch';
    machine: string;
    remotePath: string;
    destinationPath: string;
    overwrite: boolean;
    home?: string;
    json: boolean;
  }
  | {
    kind: 'error';
    error: string;
    json: boolean;
  };

function formatFailure(reason: MCPErrorReason, error: string, json: boolean): MachineFileCliResult {
  if (json) {
    return {
      exitCode: 1,
      stdout: `${JSON.stringify({ ok: false, reason, error })}\n`,
      stderr: '',
    };
  }
  return {
    exitCode: 1,
    stdout: '',
    stderr: `${error}\n`,
  };
}

function formatSuccess(
  payload: Record<string, unknown>,
  message: string,
  json: boolean,
): MachineFileCliResult {
  if (json) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ ok: true, ...payload })}\n`,
      stderr: '',
    };
  }
  return {
    exitCode: 0,
    stdout: `${message}\n`,
    stderr: '',
  };
}

function hasJsonFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === '--') break;
    if (arg === '--json') return true;
  }
  return false;
}

function validatePath(label: string, raw: string): string | null {
  if (!raw.trim()) return `${label} must not be empty`;
  if (Buffer.byteLength(raw, 'utf8') > FILE_TRANSFER_PATH_MAX_BYTES) {
    return `${label} exceeds maximum length (${FILE_TRANSFER_PATH_MAX_BYTES} bytes)`;
  }
  return null;
}

function parseMachineFileArgs(argv: readonly string[]): ParsedCommand {
  const jsonRequested = hasJsonFlag(argv);
  const subcommand = argv[0];

  if (!subcommand) {
    return { kind: 'error', error: `Missing subcommand (expected send or fetch).\n${USAGE.trimEnd()}`, json: false };
  }
  if (subcommand === '--help' || subcommand === '-h') {
    return { kind: 'help' };
  }
  if (subcommand !== 'send' && subcommand !== 'fetch') {
    return {
      kind: 'error',
      error: `Unknown file subcommand "${subcommand}" (expected send or fetch).\n${USAGE.trimEnd()}`,
      json: jsonRequested,
    };
  }

  let json = false;
  let overwrite = false;
  let home: string | undefined;
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--overwrite') {
      if (subcommand !== 'fetch') {
        return { kind: 'error', error: `Unknown option "--overwrite" for "file ${subcommand}"`, json: jsonRequested };
      }
      overwrite = true;
      continue;
    }
    if (arg === '--home') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-') || !next.trim()) {
        return { kind: 'error', error: '--home requires a directory path', json: jsonRequested };
      }
      home = next;
      i++;
      continue;
    }
    if (arg.startsWith('--home=')) {
      const value = arg.slice('--home='.length);
      if (!value.trim()) {
        return { kind: 'error', error: '--home requires a directory path', json: jsonRequested };
      }
      home = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      return { kind: 'error', error: `Unknown option "${arg}"`, json: jsonRequested };
    }
    positionals.push(arg);
  }

  if (subcommand === 'send') {
    if (positionals.length < 2) {
      return { kind: 'error', error: 'Usage: imcodes file send <machine> <sourcePath> [--home <dir>] [--json]', json };
    }
    if (positionals.length > 2) {
      return { kind: 'error', error: `Unexpected extra argument "${positionals[2]}" for "file send"`, json };
    }
    const machine = positionals[0]!.trim();
    const sourcePath = positionals[1]!;
    if (!machine) return { kind: 'error', error: 'machine must not be empty', json };
    const pathErr = validatePath('sourcePath', sourcePath);
    if (pathErr) return { kind: 'error', error: pathErr, json };
    return { kind: 'send', machine, sourcePath, ...(home !== undefined ? { home } : {}), json };
  }

  if (positionals.length < 3) {
    return {
      kind: 'error',
      error: 'Usage: imcodes file fetch <machine> <remotePath> <destinationPath> [--overwrite] [--home <dir>] [--json]',
      json,
    };
  }
  if (positionals.length > 3) {
    return { kind: 'error', error: `Unexpected extra argument "${positionals[3]}" for "file fetch"`, json };
  }
  const machine = positionals[0]!.trim();
  const remotePath = positionals[1]!;
  const destinationPath = positionals[2]!;
  if (!machine) return { kind: 'error', error: 'machine must not be empty', json };
  const remoteErr = validatePath('remotePath', remotePath);
  if (remoteErr) return { kind: 'error', error: remoteErr, json };
  const destErr = validatePath('destinationPath', destinationPath);
  if (destErr) return { kind: 'error', error: destErr, json };
  return {
    kind: 'fetch',
    machine,
    remotePath,
    destinationPath,
    overwrite,
    ...(home !== undefined ? { home } : {}),
    json,
  };
}

/**
 * Pure testable CLI runner for `imcodes file send` and `imcodes file fetch`.
 * Always wires `createSessionSharedMachineAuthorityLoader` + refresher so
 * `--home` can never bypass managed-session turn authority checks.
 */
export async function runMachineFileCli(
  argv: readonly string[],
  deps: MachineFileCliDeps = {},
): Promise<MachineFileCliResult> {
  const parsed = parseMachineFileArgs(argv);
  if (parsed.kind === 'help') {
    return { exitCode: 0, stdout: USAGE, stderr: '' };
  }
  if (parsed.kind === 'error') {
    return formatFailure(MCP_ERROR_REASONS.VALIDATION_FAILED, parsed.error, parsed.json);
  }

  const env = deps.env ?? process.env;
  const loadCred = deps.loadCredential ?? ((homeDir?: string) => loadCloudDocsDaemonCredential(homeDir, env));
  const loadSharedMachineAuthority = deps.loadSharedMachineAuthority
    ?? createSessionSharedMachineAuthorityLoader({ env });
  const refreshSharedMachineAuthority = deps.refreshSharedMachineAuthority
    ?? createSessionSharedMachineAuthorityRefresher({ env });
  const machineDeps = (deps.createMachineDeps ?? createDaemonMachineToolDeps)({
    loadCredential: () => loadCred(parsed.home),
    loadSharedMachineAuthority,
    refreshSharedMachineAuthority,
  });

  if (parsed.kind === 'send') {
    if (!machineDeps.sendFileToMachine) {
      return formatFailure(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine file transfer is not available on this node', parsed.json);
    }
    try {
      const result = await machineDeps.sendFileToMachine({
        machine: parsed.machine,
        sourcePath: parsed.sourcePath,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      if (!result.ok) {
        return formatFailure(result.reason, result.error ?? result.reason, parsed.json);
      }
      if (!result.remotePath) {
        return formatFailure(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine file transfer returned no destination path', parsed.json);
      }
      if (!result.transport) {
        return formatFailure(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine file transfer returned no transport mode', parsed.json);
      }
      return formatSuccess(
        {
          machine: parsed.machine,
          remotePath: result.remotePath,
          size: result.size,
          transport: result.transport,
          attachmentId: result.attachmentId,
        },
        `Sent ${result.size} bytes to ${parsed.machine}: ${result.remotePath} (transport=${result.transport}, attachmentId=${result.attachmentId})`,
        parsed.json,
      );
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'machine file transfer failed';
      return formatFailure(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, message, parsed.json);
    }
  }

  if (!machineDeps.fetchFileFromMachine) {
    return formatFailure(MCP_ERROR_REASONS.FEATURE_DISABLED, 'machine file transfer is not available on this node', parsed.json);
  }
  try {
    const result = await machineDeps.fetchFileFromMachine({
      machine: parsed.machine,
      sourcePath: parsed.remotePath,
      destinationPath: parsed.destinationPath,
      overwrite: parsed.overwrite,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
    if (!result.ok) {
      return formatFailure(result.reason, result.error ?? result.reason, parsed.json);
    }
    if (!result.destinationPath) {
      return formatFailure(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine file transfer returned no destination path', parsed.json);
    }
    if (!result.transport) {
      return formatFailure(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, 'machine file transfer returned no transport mode', parsed.json);
    }
    return formatSuccess(
      {
        machine: parsed.machine,
        destinationPath: result.destinationPath,
        size: result.size,
        transport: result.transport,
        attachmentId: result.attachmentId,
      },
      `Fetched ${result.size} bytes from ${parsed.machine}: ${result.destinationPath} (transport=${result.transport}, attachmentId=${result.attachmentId})`,
      parsed.json,
    );
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : 'machine file transfer failed';
    return formatFailure(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, message, parsed.json);
  }
}
