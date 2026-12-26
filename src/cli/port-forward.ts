import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MCP_ERROR_REASONS, type MCPErrorReason } from '../../shared/memory-mcp-errors.js';
import {
  PORT_FORWARD_LIMITS,
  PORT_FORWARD_TRANSPORT_PREFS,
  validatePortForwardHost,
  validatePortForwardNodeRef,
  validatePortForwardPort,
  validatePortForwardTransportPref,
  validatePortForwardTtlSeconds,
  type PortForwardTransportPref,
} from '../../shared/port-forward.js';
import {
  createDaemonMachineToolDeps,
  type DaemonCredential,
  type DaemonMachineToolDepsOverrides,
} from '../daemon/machine-mcp-deps.js';
import type { MachineToolDeps } from '../daemon/memory-mcp-tools.js';
import { runPortForwardCliCommand } from '../daemon/port-forward-trust-cli.js';
import {
  createSessionSharedMachineAuthorityLoader,
  createSessionSharedMachineAuthorityRefresher,
  type RefreshSharedMachineAuthorityFn,
} from '../daemon/shared-machine-authority.js';
import { imcodesStateDir } from '../util/imcodes-state-dir.js';

export interface FullPortForwardCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface FullPortForwardCliDeps {
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
  credentialPath?: string;
  loadCredential?: (stateDir: string, credentialPath: string) => Promise<DaemonCredential | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  createDaemonMachineToolDeps?: (
    overrides: DaemonMachineToolDepsOverrides,
  ) => Pick<MachineToolDeps, 'portForwardOpen' | 'portForwardList' | 'portForwardClose'>;
  runTrustCli?: typeof runPortForwardCliCommand;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  signal?: AbortSignal;
}

const USAGE_TEXT = [
  'Usage:',
  '  imcodes port-forward open <targetNode> <targetPort> [options]',
  '    --listen-port <port>      Local listen port (0..65535, default: 0)',
  '    --listen-node <node>      Listen node alias or ID (default: self)',
  '    --target-host <host>      Target host behind targetNode (default: 127.0.0.1)',
  `    --ttl <seconds>           Tunnel TTL (${PORT_FORWARD_LIMITS.MIN_TTL_SECONDS}..${PORT_FORWARD_LIMITS.MAX_TTL_SECONDS}, default: ${PORT_FORWARD_LIMITS.DEFAULT_TTL_SECONDS})`,
  `    --transport <mode>        ${PORT_FORWARD_TRANSPORT_PREFS.join(' | ')} (default: auto)`,
  '    --label <text>            Optional tunnel label (use --label=<val> for values starting with --)',
  '    --home <dir>              Scoped IM.codes state directory',
  '    --json                    Output JSON',
  '  imcodes port-forward list [--node <node>] [--home <dir>] [--json]',
  '  imcodes port-forward close [<tunnelId> | --all [--node <node>]] [--home <dir>] [--json]',
  '  imcodes port-forward identity [--home <dir>] [--json]',
  '  imcodes port-forward trust add <peerServerId> <publicKey> [--home <dir>] [--json]',
  '  imcodes port-forward trust remove <peerServerId> [--home <dir>] [--json]',
  '  imcodes port-forward trust list [--home <dir>] [--json]',
  '',
].join('\n');

const STRICT_INT_RE = /^\d+$/;

const COMMON_VALUE_FLAGS = new Set(['--home']);
const COMMON_BOOL_FLAGS = new Set(['--json', '--help']);
const OPEN_VALUE_FLAGS = new Set([
  ...COMMON_VALUE_FLAGS,
  '--listen-port',
  '--listen-node',
  '--target-host',
  '--ttl',
  '--transport',
  '--label',
]);
const LIST_VALUE_FLAGS = new Set([...COMMON_VALUE_FLAGS, '--node']);
const CLOSE_VALUE_FLAGS = new Set([...COMMON_VALUE_FLAGS, '--node']);
const CLOSE_BOOL_FLAGS = new Set([...COMMON_BOOL_FLAGS, '--all']);

const ALL_KNOWN_FLAGS: ReadonlySet<string> = new Set([
  ...OPEN_VALUE_FLAGS,
  ...LIST_VALUE_FLAGS,
  ...CLOSE_VALUE_FLAGS,
  ...CLOSE_BOOL_FLAGS,
  '-h',
]);

function parseStrictInt(raw: string): number | null {
  if (!STRICT_INT_RE.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isKnownOptionToken(token: string): boolean {
  if (token === '--' || token === '-h') return true;
  if (!token.startsWith('--')) return false;
  const eqIdx = token.indexOf('=');
  const name = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
  return ALL_KNOWN_FLAGS.has(name);
}

function hasStandaloneJsonFlag(args: readonly string[]): boolean {
  for (const token of args) {
    if (token === '--') break;
    if (token === '--json') return true;
  }
  return false;
}

async function readCredentialFromPath(credentialPath: string): Promise<DaemonCredential | null> {
  try {
    const raw = await readFile(credentialPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<{ serverId: string; token: string; workerUrl: string }>;
    if (!parsed.serverId || !parsed.token || !parsed.workerUrl) return null;
    return { serverUrl: parsed.workerUrl, serverId: parsed.serverId, token: parsed.token };
  } catch {
    return null;
  }
}

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  flags: Set<string>;
}

/**
 * Consume a value flag's argument strictly:
 * - Supports `--flag=value` (required for literal values starting with `--`).
 * - Rejects missing values and space-separated tokens that match any known CLI option.
 */
function readFlagValue(
  args: readonly string[],
  index: number,
  flagName: string,
  inlineValue: string | undefined,
): { ok: true; value: string; nextIndex: number } | { ok: false; error: string } {
  if (inlineValue !== undefined) {
    return { ok: true, value: inlineValue, nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined || isKnownOptionToken(next)) {
    return { ok: false, error: `Missing value for ${flagName}` };
  }
  return { ok: true, value: next, nextIndex: index + 1 };
}

function parseFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { ok: true; value: ParsedArgs } | { ok: false; error: string } {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (token === '-h') {
      flags.add('--help');
      continue;
    }
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    if (boolFlags.has(flagName)) {
      if (inlineValue !== undefined) {
        return { ok: false, error: `Option ${flagName} does not accept a value` };
      }
      flags.add(flagName);
      continue;
    }
    if (valueFlags.has(flagName)) {
      const read = readFlagValue(args, i, flagName, inlineValue);
      if (!read.ok) return read;
      values.set(flagName, read.value);
      i = read.nextIndex;
      continue;
    }
    return { ok: false, error: `Unknown option: ${flagName}` };
  }

  return { ok: true, value: { positionals, values, flags } };
}

function extractLeadingHomeFlag(
  args: readonly string[],
): { ok: true; home?: string; rest: string[] } | { ok: false; error: string } {
  let home: string | undefined;
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (token !== '--home' && !token.startsWith('--home=')) break;
    const eqIdx = token.indexOf('=');
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;
    const read = readFlagValue(args, i, '--home', inlineValue);
    if (!read.ok) return read;
    if (!read.value.trim()) {
      return { ok: false, error: 'Missing value for --home' };
    }
    home = read.value.trim();
    i = read.nextIndex + 1;
  }
  return { ok: true, ...(home !== undefined ? { home } : {}), rest: args.slice(i) };
}

function extractHomeFlagForTrust(
  args: readonly string[],
): { ok: true; home?: string; rest: string[] } | { ok: false; error: string } {
  const rest: string[] = [];
  let home: string | undefined;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      rest.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      rest.push(token);
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const eqIdx = token.indexOf('=');
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;
      const read = readFlagValue(args, i, '--home', inlineValue);
      if (!read.ok) return read;
      if (!read.value.trim()) {
        return { ok: false, error: 'Missing value for --home' };
      }
      home = read.value.trim();
      i = read.nextIndex;
      continue;
    }
    rest.push(token);
  }
  return { ok: true, ...(home !== undefined ? { home } : {}), rest };
}

function resolveHomeOverride(
  leadingHome: string | undefined,
  parsedValues: Map<string, string>,
  defaultStateDir: string,
  defaultCredentialPath: string,
): { ok: true; stateDir: string; credentialPath: string } | { ok: false; error: string } {
  const rawSubHome = parsedValues.get('--home');
  if (rawSubHome !== undefined && !rawSubHome.trim()) {
    return { ok: false, error: 'Missing value for --home' };
  }
  const effectiveHome = rawSubHome !== undefined ? rawSubHome.trim() : leadingHome;
  if (effectiveHome !== undefined) {
    const stateDir = resolve(effectiveHome);
    return { ok: true, stateDir, credentialPath: join(stateDir, 'server.json') };
  }
  return { ok: true, stateDir: defaultStateDir, credentialPath: defaultCredentialPath };
}

function formatEndpoint(host: string, port: number): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
}

export async function runFullPortForwardCli(
  argv: readonly string[],
  deps: FullPortForwardCliDeps = {},
): Promise<FullPortForwardCliResult> {
  const env = deps.env ?? process.env;
  let stdout = '';
  let stderr = '';
  const writeStdout = (text: string) => {
    stdout += text;
    deps.stdout?.(text);
  };
  const writeStderr = (text: string) => {
    stderr += text;
    deps.stderr?.(text);
  };

  const fail = (
    reason: MCPErrorReason,
    error: string,
    useJson: boolean = hasStandaloneJsonFlag(argv),
  ): FullPortForwardCliResult => {
    if (useJson) {
      writeStdout(`${JSON.stringify({ ok: false, reason, error })}\n`);
    } else {
      writeStderr(`Error: ${error}\n`);
    }
    return { exitCode: 1, stdout, stderr };
  };

  const defaultStateDir = deps.stateDir ?? imcodesStateDir(env);
  const defaultCredentialPath = deps.credentialPath ?? join(defaultStateDir, 'server.json');

  const leading = extractLeadingHomeFlag(argv);
  if (!leading.ok) {
    return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, leading.error);
  }
  const restArgs = leading.rest;
  const sub = restArgs[0];
  if (!sub || sub === '--help' || sub === '-h') {
    writeStdout(USAGE_TEXT);
    return { exitCode: sub ? 0 : 1, stdout, stderr };
  }

  if (sub === 'identity' || sub === 'trust') {
    const trustHome = extractHomeFlagForTrust(restArgs);
    if (!trustHome.ok) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, trustHome.error, hasStandaloneJsonFlag(restArgs));
    }
    const effectiveHome = trustHome.home ?? leading.home;
    const effectiveStateDir = effectiveHome !== undefined ? resolve(effectiveHome) : defaultStateDir;
    const effectiveCredentialPath = effectiveHome !== undefined
      ? join(effectiveStateDir, 'server.json')
      : defaultCredentialPath;
    const runTrust = deps.runTrustCli ?? runPortForwardCliCommand;
    const code = await runTrust(trustHome.rest, {
      role: 'full',
      stateDir: effectiveStateDir,
      credentialPath: effectiveCredentialPath,
      stdout: writeStdout,
      stderr: writeStderr,
    });
    return { exitCode: code, stdout, stderr };
  }

  const subArgs = restArgs.slice(1);
  const buildMachineDeps = (effectiveStateDir: string, effectiveCredentialPath: string) => {
    const credLoader = deps.loadCredential
      ?? ((_stateDir: string, credPath: string) => readCredentialFromPath(credPath));
    // Always evaluate session authority against the real process env — --home
    // scopes credential/trust files only and must never bypass managed-session checks.
    const authorityLoader = deps.loadSharedMachineAuthority
      ?? createSessionSharedMachineAuthorityLoader({ env });
    const authorityRefresher = deps.refreshSharedMachineAuthority
      ?? createSessionSharedMachineAuthorityRefresher({ env });
    const factory = deps.createDaemonMachineToolDeps ?? createDaemonMachineToolDeps;
    return factory({
      loadCredential: () => credLoader(effectiveStateDir, effectiveCredentialPath),
      loadSharedMachineAuthority: authorityLoader,
      refreshSharedMachineAuthority: authorityRefresher,
    });
  };

  if (sub === 'open') {
    const parsed = parseFlags(subArgs, OPEN_VALUE_FLAGS, COMMON_BOOL_FLAGS);
    if (!parsed.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, parsed.error, hasStandaloneJsonFlag(subArgs));
    if (parsed.value.flags.has('--help')) {
      writeStdout(USAGE_TEXT);
      return { exitCode: 0, stdout, stderr };
    }
    const { positionals, values, flags } = parsed.value;
    const useJson = flags.has('--json');
    const resolvedPaths = resolveHomeOverride(leading.home, values, defaultStateDir, defaultCredentialPath);
    if (!resolvedPaths.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, resolvedPaths.error, useJson);

    if (positionals.length !== 2) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Usage: imcodes port-forward open <targetNode> <targetPort> [options]', useJson);
    }
    const targetNode = validatePortForwardNodeRef(positionals[0]);
    if (!targetNode) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `Invalid targetNode: ${positionals[0]}`, useJson);
    }
    const targetPortNum = parseStrictInt(positionals[1]!);
    const targetPort = targetPortNum === null ? null : validatePortForwardPort(targetPortNum, false);
    if (targetPort === null) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'targetPort must be an integer in [1, 65535]', useJson);
    }

    let listenPort: number | undefined;
    const rawListenPort = values.get('--listen-port');
    if (rawListenPort !== undefined) {
      const parsedNum = parseStrictInt(rawListenPort);
      const valid = parsedNum === null ? null : validatePortForwardPort(parsedNum, true);
      if (valid === null) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'listenPort must be an integer in [0, 65535]', useJson);
      }
      listenPort = valid;
    }

    let listenNode: string | undefined;
    const rawListenNode = values.get('--listen-node');
    if (rawListenNode !== undefined) {
      const valid = validatePortForwardNodeRef(rawListenNode);
      if (!valid) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `Invalid listenNode: ${rawListenNode}`, useJson);
      }
      listenNode = valid;
    }

    let targetHost: string | undefined;
    const rawTargetHost = values.get('--target-host');
    if (rawTargetHost !== undefined) {
      const valid = validatePortForwardHost(rawTargetHost);
      if (!valid) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `Invalid targetHost: ${rawTargetHost}`, useJson);
      }
      targetHost = valid;
    }

    let ttlSeconds: number | undefined;
    const rawTtl = values.get('--ttl');
    if (rawTtl !== undefined) {
      const parsedNum = parseStrictInt(rawTtl);
      const valid = parsedNum === null ? null : validatePortForwardTtlSeconds(parsedNum);
      if (valid === null) {
        return fail(
          MCP_ERROR_REASONS.VALIDATION_FAILED,
          `ttl must be an integer in [${PORT_FORWARD_LIMITS.MIN_TTL_SECONDS}, ${PORT_FORWARD_LIMITS.MAX_TTL_SECONDS}]`,
          useJson,
        );
      }
      ttlSeconds = valid;
    }

    let transport: PortForwardTransportPref | undefined;
    const rawTransport = values.get('--transport');
    if (rawTransport !== undefined) {
      const valid = validatePortForwardTransportPref(rawTransport);
      if (!valid) {
        return fail(
          MCP_ERROR_REASONS.VALIDATION_FAILED,
          `transport must be one of: ${PORT_FORWARD_TRANSPORT_PREFS.join(', ')}`,
          useJson,
        );
      }
      transport = valid;
    }

    let label: string | undefined;
    const rawLabel = values.get('--label');
    if (rawLabel !== undefined) {
      const trimmed = rawLabel.trim();
      if (trimmed.length > PORT_FORWARD_LIMITS.MAX_LABEL_LENGTH) {
        return fail(
          MCP_ERROR_REASONS.VALIDATION_FAILED,
          `label must be at most ${PORT_FORWARD_LIMITS.MAX_LABEL_LENGTH} characters`,
          useJson,
        );
      }
      if (trimmed.length > 0) label = trimmed;
    }

    try {
      const machineDeps = buildMachineDeps(resolvedPaths.stateDir, resolvedPaths.credentialPath);
      if (!machineDeps.portForwardOpen) {
        return fail(MCP_ERROR_REASONS.FEATURE_DISABLED, 'port forwarding is not available on this node', useJson);
      }
      const res = await machineDeps.portForwardOpen({
        targetNode,
        targetPort,
        ...(listenPort !== undefined ? { listenPort } : {}),
        ...(listenNode !== undefined ? { listenNode } : {}),
        ...(targetHost !== undefined ? { targetHost } : {}),
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
        ...(transport !== undefined ? { transport } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      if (!res.ok) return fail(res.reason, res.error ?? res.reason, useJson);
      if (useJson) {
        writeStdout(`${JSON.stringify({ ok: true, tunnel: res.tunnel })}\n`);
      } else {
        const t = res.tunnel;
        const listenAddress = formatEndpoint(t.listenHost, t.listenPort);
        const targetAddress = formatEndpoint(t.targetHost, t.targetPort);
        const expiresIso = new Date(t.expiresAt).toISOString();
        writeStdout([
          `Tunnel ID:      ${t.tunnelId}`,
          `Listen Address: ${listenAddress}`,
          `Target Node:    ${t.targetNode}`,
          `Target:         ${targetAddress}`,
          `Transport:      ${t.transportMode}`,
          `Expires At:     ${expiresIso}`,
          ...(t.label ? [`Label:          ${t.label}`] : []),
          '',
        ].join('\n'));
      }
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      return fail(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, err instanceof Error ? err.message : String(err), useJson);
    }
  }

  if (sub === 'list') {
    const parsed = parseFlags(subArgs, LIST_VALUE_FLAGS, COMMON_BOOL_FLAGS);
    if (!parsed.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, parsed.error, hasStandaloneJsonFlag(subArgs));
    if (parsed.value.flags.has('--help')) {
      writeStdout(USAGE_TEXT);
      return { exitCode: 0, stdout, stderr };
    }
    const { positionals, values, flags } = parsed.value;
    const useJson = flags.has('--json');
    const resolvedPaths = resolveHomeOverride(leading.home, values, defaultStateDir, defaultCredentialPath);
    if (!resolvedPaths.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, resolvedPaths.error, useJson);
    if (positionals.length > 0) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Usage: imcodes port-forward list [--node <node>] [--home <dir>] [--json]', useJson);
    }
    let node: string | undefined;
    const rawNode = values.get('--node');
    if (rawNode !== undefined) {
      const valid = validatePortForwardNodeRef(rawNode);
      if (!valid) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `Invalid node filter: ${rawNode}`, useJson);
      node = valid;
    }

    try {
      const machineDeps = buildMachineDeps(resolvedPaths.stateDir, resolvedPaths.credentialPath);
      if (!machineDeps.portForwardList) {
        return fail(MCP_ERROR_REASONS.FEATURE_DISABLED, 'port forwarding is not available on this node', useJson);
      }
      const res = await machineDeps.portForwardList({
        ...(node !== undefined ? { node } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      if (!res.ok) return fail(res.reason, res.error ?? res.reason, useJson);
      if (useJson) {
        writeStdout(`${JSON.stringify({ ok: true, tunnels: res.tunnels })}\n`);
      } else if (res.tunnels.length === 0) {
        writeStdout('No active port forwards.\n');
      } else {
        const lines = ['TUNNEL_ID\tLISTEN_PORT\tTARGET_NODE\tTARGET\tTRANSPORT\tLABEL'];
        for (const t of res.tunnels) {
          lines.push([
            t.tunnelId,
            String(t.listenPort),
            t.targetNode,
            formatEndpoint(t.targetHost, t.targetPort),
            t.transportMode,
            t.label ?? '',
          ].join('\t'));
        }
        writeStdout(`${lines.join('\n')}\n`);
      }
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      return fail(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, err instanceof Error ? err.message : String(err), useJson);
    }
  }

  if (sub === 'close') {
    const parsed = parseFlags(subArgs, CLOSE_VALUE_FLAGS, CLOSE_BOOL_FLAGS);
    if (!parsed.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, parsed.error, hasStandaloneJsonFlag(subArgs));
    if (parsed.value.flags.has('--help')) {
      writeStdout(USAGE_TEXT);
      return { exitCode: 0, stdout, stderr };
    }
    const { positionals, values, flags } = parsed.value;
    const useJson = flags.has('--json');
    const resolvedPaths = resolveHomeOverride(leading.home, values, defaultStateDir, defaultCredentialPath);
    if (!resolvedPaths.ok) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, resolvedPaths.error, useJson);
    if (positionals.length > 1) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Usage: imcodes port-forward close [<tunnelId> | --all [--node <node>]] [--home <dir>] [--json]', useJson);
    }

    const hasTunnelIdArg = positionals.length > 0;
    const all = flags.has('--all');
    const rawNode = values.get('--node');

    // Enforce positional-vs-bulk mutual exclusion BEFORE trimming/validating so
    // inputs like `close "   " --all` can never fall through to a bulk close.
    if (hasTunnelIdArg && all) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Cannot combine <tunnelId> with --all', useJson);
    }
    if (hasTunnelIdArg && rawNode !== undefined) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Cannot combine <tunnelId> with --node', useJson);
    }
    if (!hasTunnelIdArg && !all) {
      return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'Specify <tunnelId> or --all', useJson);
    }

    let tunnelId: string | undefined;
    if (hasTunnelIdArg) {
      const trimmed = positionals[0]!.trim();
      if (!trimmed) {
        return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, 'tunnelId must not be empty', useJson);
      }
      tunnelId = trimmed;
    }

    let node: string | undefined;
    if (rawNode !== undefined) {
      const valid = validatePortForwardNodeRef(rawNode);
      if (!valid) return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `Invalid node filter: ${rawNode}`, useJson);
      node = valid;
    }

    try {
      const machineDeps = buildMachineDeps(resolvedPaths.stateDir, resolvedPaths.credentialPath);
      if (!machineDeps.portForwardClose) {
        return fail(MCP_ERROR_REASONS.FEATURE_DISABLED, 'port forwarding is not available on this node', useJson);
      }
      const res = await machineDeps.portForwardClose({
        ...(tunnelId ? { tunnelId } : {}),
        ...(all ? { all: true } : {}),
        ...(node !== undefined ? { node } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      if (!res.ok) return fail(res.reason, res.error ?? res.reason, useJson);
      if (useJson) {
        writeStdout(`${JSON.stringify({ ok: true, closedCount: res.closedCount, closedTunnelIds: res.closedTunnelIds })}\n`);
      } else {
        const suffix = res.closedTunnelIds.length > 0 ? `: ${res.closedTunnelIds.join(', ')}` : '';
        writeStdout(`Closed ${res.closedCount} tunnel(s)${suffix}.\n`);
      }
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      return fail(MCP_ERROR_REASONS.CONTROL_PLANE_UNAVAILABLE, err instanceof Error ? err.message : String(err), useJson);
    }
  }

  return fail(MCP_ERROR_REASONS.VALIDATION_FAILED, `Unknown port-forward subcommand: ${sub}. Use --help for usage.`);
}
