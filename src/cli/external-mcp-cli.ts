import {
  EXTERNAL_MCP_ACCESS_CLASS,
  EXTERNAL_MCP_MAX_REGISTRATION_BYTES,
  EXTERNAL_MCP_MAX_SOURCES_PER_NODE,
  EXTERNAL_MCP_PROTOCOL_VERSION,
  EXTERNAL_MCP_TRANSPORT,
  sanitizeExternalMcpErrorCode,
  type ExternalMcpAccessClass,
  type ExternalMcpRegistration,
  validateExternalMcpRegistration,
} from '../../shared/external-mcp.js';
import { readBoundedRegularFileNoFollow } from '../external-mcp/fs-security.js';
import {
  inspectLocalExternalMcpProviders,
  listExternalMcpRegistrations,
  loadRawExternalMcpRegistrations,
  registerExternalMcp,
  unregisterExternalMcp,
} from '../external-mcp/registry.js';
import {
  createBridgeFromRegistration,
  type StandardMcpExternalBridgeHandle,
} from '../external-mcp/standard-mcp-bridge.js';

const MAX_SERVE_CONFIG_BYTES = EXTERNAL_MCP_MAX_REGISTRATION_BYTES * EXTERNAL_MCP_MAX_SOURCES_PER_NODE + 4096;

export interface ExternalMcpCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function parseKeyValuePair(raw: string): { ok: true; key: string; value: string } | { ok: false; error: string } {
  const eq = raw.indexOf('=');
  if (eq <= 0) return { ok: false, error: 'Invalid key=value pair (expected KEY=VALUE)' };
  const key = raw.slice(0, eq).trim();
  const value = raw.slice(eq + 1);
  if (!key) return { ok: false, error: 'Empty key in key=value pair' };
  return { ok: true, key, value };
}

function takeFlagValue(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const next = args[index + 1];
  if (next === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function formatUsage(): string {
  return [
    'Usage: imcodes external-mcp <subcommand> [options]',
    '',
    'Subcommands:',
    '  register   Register a standard MCP server (stdio or Streamable HTTP)',
    '  unregister <sourceId>  Remove a registered external MCP server',
    '  list       List declarative registrations (redacted) and live IPC providers',
    '  serve      Bridge one or all registered external MCP servers to local IPC',
    '',
    'Register options:',
    '  --id <sourceId>           Unique source identifier ([a-z0-9_-]{1,48})',
    '  --group <groupId>         Tool group identifier ([a-z0-9_-]{1,48})',
    '  --summary <text>          Short human-readable group summary',
    '  --aliases <a,b>           Optional comma-separated group aliases',
    '  --access-class <mode>     view | execute (default: execute)',
    '  --timeout-ms <ms>         Tool call timeout (1000..120000)',
    '  --command <cmd>           Stdio MCP server executable',
    '  --arg <arg>               Stdio argument (repeatable)',
    '  --env <K=V>               Stdio env var (repeatable; redacted in list)',
    '  --cwd <path>              Stdio working directory',
    '  --url <httpUrl>           Streamable HTTP MCP server endpoint',
    '  --header <K=V>            HTTP header (repeatable; redacted in list)',
    '  --dir <path>              Override discovery directory',
    '  --json                    Print JSON output',
  ].join('\n');
}

async function handleRegister(args: readonly string[]): Promise<ExternalMcpCliResult> {
  let sourceId = '';
  let groupId = '';
  let groupSummary = '';
  let groupAliases: string[] | undefined;
  let accessClass: ExternalMcpAccessClass | undefined;
  let timeoutMs: number | undefined;
  let command: string | undefined;
  const cmdArgs: string[] = [];
  const env: Record<string, string> = {};
  let cwd: string | undefined;
  let url: string | undefined;
  const headers: Record<string, string> = {};
  let dir: string | undefined;
  let jsonOutput = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--id') {
      const taken = takeFlagValue(args, i, token); sourceId = taken.value; i = taken.nextIndex;
    } else if (token === '--group') {
      const taken = takeFlagValue(args, i, token); groupId = taken.value; i = taken.nextIndex;
    } else if (token === '--summary') {
      const taken = takeFlagValue(args, i, token); groupSummary = taken.value; i = taken.nextIndex;
    } else if (token === '--aliases') {
      const taken = takeFlagValue(args, i, token);
      groupAliases = taken.value.split(',').map((s) => s.trim()).filter(Boolean);
      i = taken.nextIndex;
    } else if (token === '--access-class') {
      const taken = takeFlagValue(args, i, token);
      if (taken.value !== EXTERNAL_MCP_ACCESS_CLASS.VIEW && taken.value !== EXTERNAL_MCP_ACCESS_CLASS.EXECUTE) {
        return { exitCode: 1, stdout: '', stderr: 'Invalid --access-class (expected view or execute)\n' };
      }
      accessClass = taken.value;
      i = taken.nextIndex;
    } else if (token === '--timeout-ms') {
      const taken = takeFlagValue(args, i, token);
      const parsed = Number(taken.value);
      if (!Number.isInteger(parsed)) {
        return { exitCode: 1, stdout: '', stderr: 'Invalid --timeout-ms (expected integer)\n' };
      }
      timeoutMs = parsed;
      i = taken.nextIndex;
    } else if (token === '--command') {
      const taken = takeFlagValue(args, i, token); command = taken.value; i = taken.nextIndex;
    } else if (token === '--arg') {
      const taken = takeFlagValue(args, i, token); cmdArgs.push(taken.value); i = taken.nextIndex;
    } else if (token === '--env') {
      const taken = takeFlagValue(args, i, token);
      const kv = parseKeyValuePair(taken.value);
      if (!kv.ok) return { exitCode: 1, stdout: '', stderr: `${kv.error}\n` };
      env[kv.key] = kv.value;
      i = taken.nextIndex;
    } else if (token === '--cwd') {
      const taken = takeFlagValue(args, i, token); cwd = taken.value; i = taken.nextIndex;
    } else if (token === '--url') {
      const taken = takeFlagValue(args, i, token); url = taken.value; i = taken.nextIndex;
    } else if (token === '--header') {
      const taken = takeFlagValue(args, i, token);
      const kv = parseKeyValuePair(taken.value);
      if (!kv.ok) return { exitCode: 1, stdout: '', stderr: `${kv.error}\n` };
      headers[kv.key] = kv.value;
      i = taken.nextIndex;
    } else if (token === '--dir') {
      const taken = takeFlagValue(args, i, token); dir = taken.value; i = taken.nextIndex;
    } else if (token === '--json') {
      jsonOutput = true;
    } else {
      return { exitCode: 1, stdout: '', stderr: 'Unknown option\n' };
    }
  }

  if (command && url) {
    return { exitCode: 1, stdout: '', stderr: 'Specify either --command (stdio) or --url (http), not both.\n' };
  }
  if (!command && !url) {
    return { exitCode: 1, stdout: '', stderr: 'Missing transport: specify either --command or --url.\n' };
  }

  const registration: ExternalMcpRegistration = {
    version: EXTERNAL_MCP_PROTOCOL_VERSION,
    sourceId,
    groupId,
    groupSummary,
    ...(groupAliases && groupAliases.length > 0 ? { groupAliases } : {}),
    ...(accessClass ? { accessClass } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    transport: command
      ? {
          type: EXTERNAL_MCP_TRANSPORT.STDIO,
          command,
          ...(cmdArgs.length > 0 ? { args: cmdArgs } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(cwd ? { cwd } : {}),
        }
      : {
          type: EXTERNAL_MCP_TRANSPORT.HTTP,
          url: url!,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        },
  };

  const saved = await registerExternalMcp(registration, { dir });
  if (jsonOutput) {
    return { exitCode: 0, stdout: `${JSON.stringify(saved, null, 2)}\n`, stderr: '' };
  }
  return {
    exitCode: 0,
    stdout: `Registered external MCP source "${saved.registration.sourceId}" (group=${saved.registration.groupId}) -> ${saved.path}\nEndpoint: ${saved.endpoint}\n`,
    stderr: '',
  };
}

async function handleUnregister(args: readonly string[]): Promise<ExternalMcpCliResult> {
  let sourceId = '';
  let dir: string | undefined;
  let jsonOutput = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--dir') {
      const taken = takeFlagValue(args, i, token); dir = taken.value; i = taken.nextIndex;
    } else if (token === '--json') {
      jsonOutput = true;
    } else if (!token.startsWith('-') && !sourceId) {
      sourceId = token;
    } else {
      return { exitCode: 1, stdout: '', stderr: `Unknown argument: ${token}\n` };
    }
  }
  if (!sourceId) {
    return { exitCode: 1, stdout: '', stderr: 'Missing <sourceId>.\n' };
  }

  const res = await unregisterExternalMcp(sourceId, { dir });
  if (jsonOutput) {
    return { exitCode: 0, stdout: `${JSON.stringify({ sourceId, ...res }, null, 2)}\n`, stderr: '' };
  }
  return {
    exitCode: 0,
    stdout: res.removed
      ? `Unregistered external MCP source "${sourceId}" (${res.path}).\n`
      : `External MCP source "${sourceId}" was not registered.\n`,
    stderr: '',
  };
}

async function handleList(args: readonly string[]): Promise<ExternalMcpCliResult> {
  let dir: string | undefined;
  let jsonOutput = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--dir') {
      const taken = takeFlagValue(args, i, token); dir = taken.value; i = taken.nextIndex;
    } else if (token === '--json') {
      jsonOutput = true;
    } else {
      return { exitCode: 1, stdout: '', stderr: 'Unknown option\n' };
    }
  }

  const [registrations, providers] = await Promise.all([
    listExternalMcpRegistrations({ dir }),
    inspectLocalExternalMcpProviders({ dir }),
  ]);

  if (jsonOutput) {
    return {
      exitCode: 0,
      stdout: `${JSON.stringify({ registrations, providers }, null, 2)}\n`,
      stderr: '',
    };
  }

  const lines: string[] = [];
  lines.push(`Registrations (${registrations.length}):`);
  for (const reg of registrations) {
    const transportDesc = reg.transport.type === EXTERNAL_MCP_TRANSPORT.STDIO
      ? `stdio:${reg.transport.command}`
      : `http:${reg.transport.url}`;
    lines.push(`  - ${reg.sourceId} (group=${reg.groupId}, access=${reg.accessClass}, ${transportDesc})`);
  }
  lines.push(`Live providers (${providers.length}):`);
  for (const p of providers) {
    const status = p.pidAlive && p.endpointPresent ? 'live' : 'stale';
    lines.push(`  - ${p.sourceId} (group=${p.descriptor.groupId}, pid=${p.descriptor.pid}, status=${status}, endpoint=${p.endpoint})`);
  }
  return { exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
}

async function loadRegistrationsForServe(args: readonly string[]): Promise<{
  registrations: ExternalMcpRegistration[];
  dir?: string;
}> {
  let targetId: string | undefined;
  let serveAll = false;
  let configPath: string | undefined;
  let dir: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--id') {
      const taken = takeFlagValue(args, i, token); targetId = taken.value; i = taken.nextIndex;
    } else if (token === '--all') {
      serveAll = true;
    } else if (token === '--config') {
      const taken = takeFlagValue(args, i, token); configPath = taken.value; i = taken.nextIndex;
    } else if (token === '--dir') {
      const taken = takeFlagValue(args, i, token); dir = taken.value; i = taken.nextIndex;
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }

  if (configPath) {
    const read = await readBoundedRegularFileNoFollow(configPath, MAX_SERVE_CONFIG_BYTES);
    if (!read.ok) {
      throw new Error(`config_${read.error}`);
    }
    const parsed = JSON.parse(read.bytes.toString('utf8')) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    if (items.length > EXTERNAL_MCP_MAX_SOURCES_PER_NODE) {
      throw new Error('too_many_external_mcp_sources');
    }
    const registrations: ExternalMcpRegistration[] = [];
    for (const item of items) {
      const validated = validateExternalMcpRegistration(item);
      if (!validated.ok) throw new Error(validated.error);
      registrations.push(validated.value);
    }
    return { registrations, dir };
  }

  const all = await loadRawExternalMcpRegistrations({ dir });
  if (targetId) {
    const found = all.filter((reg) => reg.sourceId === targetId);
    if (found.length === 0) throw new Error(`registration_not_found:${targetId}`);
    return { registrations: found, dir };
  }
  if (!serveAll && all.length === 0) {
    return { registrations: [], dir };
  }
  return { registrations: all, dir };
}

/** Run the `imcodes external-mcp` CLI command. */
export async function runExternalMcpCli(
  argv: readonly string[],
  options: { signal?: AbortSignal } = {},
): Promise<ExternalMcpCliResult> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    return { exitCode: 0, stdout: `${formatUsage()}\n`, stderr: '' };
  }

  try {
    if (subcommand === 'register') return await handleRegister(rest);
    if (subcommand === 'unregister') return await handleUnregister(rest);
    if (subcommand === 'list') return await handleList(rest);
    if (subcommand === 'serve') {
      const { registrations, dir } = await loadRegistrationsForServe(rest);
      if (registrations.length === 0) {
        return { exitCode: 1, stdout: '', stderr: 'No external MCP registrations found to serve.\n' };
      }
      const handles: StandardMcpExternalBridgeHandle[] = [];
      try {
        for (const reg of registrations) {
          handles.push(await createBridgeFromRegistration(reg, dir));
        }
        await new Promise<void>((resolve) => {
          const onStop = () => resolve();
          if (options.signal?.aborted) {
            resolve();
            return;
          }
          options.signal?.addEventListener('abort', onStop, { once: true });
          process.once('SIGINT', onStop);
          process.once('SIGTERM', onStop);
        });
      } finally {
        await Promise.allSettled(handles.map((handle) => handle.stop()));
      }
      return {
        exitCode: 0,
        stdout: `Served ${handles.length} external MCP provider(s).\n`,
        stderr: '',
      };
    }
    return { exitCode: 1, stdout: '', stderr: `Unknown subcommand: ${subcommand}\n${formatUsage()}\n` };
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: `${sanitizeExternalMcpErrorCode(err)}\n` };
  }
}
