import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  COMPUTER_USE_DOC_TOPICS,
  COMPUTER_USE_MAX_ARGUMENT_BYTES,
  COMPUTER_USE_MIN_TIMEOUT_MS,
  COMPUTER_USE_TOOLS,
  computerUseDocs,
  computerUseMaxTimeoutMs,
  type ComputerUseDocTopic,
  type ComputerUseToolName,
} from '../../shared/computer-use.js';
import {
  classifyMachineTarget,
  isLocalComputerUseAlias,
} from '../../shared/machine-reference.js';
import {
  defaultRemoteExecShellForOs,
  type RemoteExecShell,
} from '../../shared/remote-exec.js';
import { SHARED_MACHINE_AUTHORITY_ACTOR_KIND } from '../../shared/shared-machine-authority.js';
import {
  classifyAuthorityDenial,
  listMachines as clientListMachines,
  MachineControlPlaneError,
  type MachineListItem,
} from '../daemon/machine-exec-client.js';
import {
  createDaemonMachineToolDeps,
  loadDaemonCredential,
  type DaemonCredential,
  type DaemonMachineToolDepsOverrides,
} from '../daemon/machine-mcp-deps.js';
import type { ComputerUseToolResult, MachineToolDeps } from '../daemon/memory-mcp-tools.js';
import {
  createSessionSharedMachineAuthorityRefresher,
  createSessionTurnAuthorityStateLoader,
  type RefreshSharedMachineAuthorityFn,
} from '../daemon/shared-machine-authority.js';
import { quoteWindowsArgument } from '../node/windows-user-session.js';
import { shellQuote } from '../util/shell-quote.js';

const COMPUTER_USE_TOOL_SET = new Set<string>(COMPUTER_USE_TOOLS);
const COMPUTER_USE_DOC_TOPIC_SET = new Set<string>(COMPUTER_USE_DOC_TOPICS);
const SHELL_SESSION1_TOOL: ComputerUseToolName = 'shell_session1';
const BASE64_TRUNCATE_IMAGE_DATA_CHARS = 256;
const BASE64_TRUNCATE_FIELD_CHARS = 1024;
const BASE64_FIELD_NAMES = new Set(['data', 'imageBase64', 'screenshot', 'pngBase64', 'jpegBase64']);

export interface MachineRcuCliDeps {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  createDaemonMachineToolDeps?: (overrides?: DaemonMachineToolDepsOverrides) => Pick<MachineToolDeps, 'computerUseCall'> & Partial<Pick<MachineToolDeps, 'listMachines'>>;
  listMachines?: typeof clientListMachines;
  loadCredential?: () => Promise<DaemonCredential | null>;
  loadSharedMachineAuthority?: () => Promise<string | null>;
  refreshSharedMachineAuthority?: RefreshSharedMachineAuthorityFn;
  participantTurnRequired?: () => Promise<boolean>;
  isOwnerTurnAuthority?: () => Promise<boolean>;
  localComputerUseCall?: DaemonMachineToolDepsOverrides['localComputerUseCall'];
  readFile?: (path: string, encoding: BufferEncoding) => Promise<string>;
  stdin?: AsyncIterable<Buffer | string> | string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  signal?: AbortSignal;
}

interface ParsedRcuArgs {
  mode: 'help' | 'docs' | 'call';
  json: boolean;
  topic?: string;
  machine?: string;
  tool?: string;
  argsJson?: string;
  argsFile?: string;
  timeoutRaw?: string;
  home?: string;
  stdin: boolean;
  commandTokens: string[];
}

function usageText(): string {
  return [
    'Usage:',
    '  imcodes rcu docs [topic] [--json]',
    '  imcodes rcu <machine> <tool> [--args <json> | --args-file <path>] [--timeout <ms>] [--home <dir>] [--json]',
    '  imcodes rcu <machine> shell_session1 [--timeout <ms>] [--home <dir>] [--json] -- <command...>',
    '  imcodes rcu <machine> shell_session1 --stdin [--timeout <ms>] [--home <dir>] [--json]',
    '',
    'Alias: imcodes computer-use',
    `Doc topics: ${COMPUTER_USE_DOC_TOPICS.join(', ')} (default: overview)`,
    'Options:',
    '  --args <json>        Inline JSON object arguments',
    '  --args-file <path>   Read JSON object arguments from UTF-8 file',
    '  --stdin              Read shell_session1 command from stdin',
    `  --timeout <ms>       Request timeout (${COMPUTER_USE_MIN_TIMEOUT_MS}..max ms per tool)`,
    '  --home <dir>         Load server.json from specified state directory',
    '  --json               Emit single-line JSON output (preserves full payload)',
    '  -h, --help           Show this help message',
    '',
    'Exit codes: 0 ok, remote exitCode (shell_session1), 124 timeout, 125 indeterminate, 1 error.',
  ].join('\n') + '\n';
}

function parseFlagValue(argv: string[], index: number, flag: string): { value: string; nextIndex: number } | { error: string } {
  const token = argv[index]!;
  if (token === flag) {
    const value = argv[index + 1];
    if (value === undefined) return { error: `missing value for ${flag}` };
    return { value, nextIndex: index + 1 };
  }
  if (token.startsWith(`${flag}=`)) {
    return { value: token.slice(flag.length + 1), nextIndex: index };
  }
  return { error: `unknown option: ${token}` };
}

function parseRcuArgs(argv: string[]): { ok: true; value: ParsedRcuArgs } | { ok: false; error: string } {
  const positionals: string[] = [];
  let commandTokens: string[] = [];
  let json = false;
  let stdin = false;
  let help = false;
  let argsJson: string | undefined;
  let argsFile: string | undefined;
  let timeoutRaw: string | undefined;
  let home: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--') {
      commandTokens = argv.slice(i + 1);
      break;
    }
    if (token === '-h' || token === '--help') {
      help = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--stdin') {
      stdin = true;
      continue;
    }
    if (token === '--args' || token.startsWith('--args=')) {
      const parsed = parseFlagValue(argv, i, '--args');
      if ('error' in parsed) return { ok: false, error: parsed.error };
      if (argsJson !== undefined) return { ok: false, error: 'duplicate --args option' };
      argsJson = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === '--args-file' || token.startsWith('--args-file=')) {
      const parsed = parseFlagValue(argv, i, '--args-file');
      if ('error' in parsed) return { ok: false, error: parsed.error };
      if (argsFile !== undefined) return { ok: false, error: 'duplicate --args-file option' };
      argsFile = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === '--timeout' || token.startsWith('--timeout=')) {
      const parsed = parseFlagValue(argv, i, '--timeout');
      if ('error' in parsed) return { ok: false, error: parsed.error };
      if (timeoutRaw !== undefined) return { ok: false, error: 'duplicate --timeout option' };
      timeoutRaw = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const parsed = parseFlagValue(argv, i, '--home');
      if ('error' in parsed) return { ok: false, error: parsed.error };
      if (home !== undefined) return { ok: false, error: 'duplicate --home option' };
      if (!parsed.value.trim()) return { ok: false, error: '--home requires a non-empty directory' };
      home = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (token.startsWith('-')) {
      return { ok: false, error: `unknown option: ${token}` };
    }
    positionals.push(token);
  }

  if (help) {
    return { ok: true, value: { mode: 'help', json, stdin: false, commandTokens: [] } };
  }
  if (positionals.length === 0) {
    return { ok: false, error: 'missing command arguments' };
  }

  if (positionals[0] === 'help') {
    return { ok: true, value: { mode: 'help', json, stdin: false, commandTokens: [] } };
  }

  if (positionals[0] === 'docs') {
    if (positionals.length > 2) {
      return { ok: false, error: `unexpected extra argument for docs: ${positionals[2]}` };
    }
    if (commandTokens.length > 0 || stdin || argsJson !== undefined || argsFile !== undefined || timeoutRaw !== undefined || home !== undefined) {
      return { ok: false, error: 'docs accepts only [topic] and --json' };
    }
    return {
      ok: true,
      value: {
        mode: 'docs',
        json,
        topic: positionals[1] ?? 'overview',
        stdin: false,
        commandTokens: [],
      },
    };
  }

  if (positionals.length < 2) {
    return { ok: false, error: 'usage: imcodes rcu <machine> <tool> [options]' };
  }
  if (positionals.length > 2) {
    return { ok: false, error: `unexpected argument before "--": ${positionals[2]}` };
  }

  return {
    ok: true,
    value: {
      mode: 'call',
      json,
      machine: positionals[0],
      tool: positionals[1],
      argsJson,
      argsFile,
      timeoutRaw,
      home,
      stdin,
      commandTokens,
    },
  };
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObjectArguments(raw: string, source: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const byteLen = Buffer.byteLength(raw, 'utf8');
  if (byteLen > COMPUTER_USE_MAX_ARGUMENT_BYTES) {
    return { ok: false, error: `${source} exceeds max size (${byteLen} > ${COMPUTER_USE_MAX_ARGUMENT_BYTES} bytes)` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `invalid JSON in ${source}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!isPlainJsonObject(parsed)) {
    return { ok: false, error: `${source} must be a JSON object` };
  }
  return { ok: true, value: parsed };
}

function quotePowerShellSingle(value: string): string {
  // PowerShell treats ASCII ' and Unicode curly single quotes as delimiters inside single-quoted strings.
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (ch) => `${ch}${ch}`)}'`;
}

/**
 * Build a Windows PowerShell 5.1-compatible command that preserves exact argv boundaries
 * (including empty strings, spaces, literal quotes, and trailing backslashes) for native
 * executables via `ProcessStartInfo` while still supporting cmdlets/functions/scripts via `&`.
 */
function formatPowerShellCommandTokens(tokens: readonly string[]): string {
  const psCommand = quotePowerShellSingle(tokens[0]!);
  const args = tokens.slice(1);
  const psArgs = `@(${args.map(quotePowerShellSingle).join(',')})`;
  const nativeArgsLine = quotePowerShellSingle(args.map(quoteWindowsArgument).join(' '));
  return [
    `$__c=${psCommand}`,
    `$__a=${psArgs}`,
    `$__r=Get-Command -Name $__c -ErrorAction Stop|Select-Object -First 1`,
    `if($__r.CommandType -eq 'Application'){$__p=New-Object Diagnostics.Process;$__s=$__p.StartInfo;$__s.FileName=$__r.Source;$__s.Arguments=${nativeArgsLine};$__s.UseShellExecute=$false;$__s.RedirectStandardOutput=$true;$__s.RedirectStandardError=$true;$__s.WorkingDirectory=(Get-Location -PSProvider FileSystem).ProviderPath;[void]$__p.Start();$__o=$__p.StandardOutput.ReadToEndAsync();$__e=$__p.StandardError.ReadToEndAsync();$__p.WaitForExit();[Console]::Out.Write($__o.GetAwaiter().GetResult());[Console]::Error.Write($__e.GetAwaiter().GetResult());exit $__p.ExitCode}else{& $__c @__a}`,
  ].join(';');
}

/**
 * Serialize `shell_session1` positional command tokens for the target shell.
 * A single token is treated as a raw command string verbatim (matching `--stdin`);
 * multiple tokens preserve exact argv boundaries for POSIX `sh`/`bash` or Windows PowerShell 5.1+.
 */
export function formatShellSession1CommandTokens(
  tokens: readonly string[],
  shell: RemoteExecShell,
): string {
  if (tokens.length === 0) return '';
  if (tokens.length === 1) return tokens[0]!;
  if (shell === 'powershell') {
    return formatPowerShellCommandTokens(tokens);
  }
  return tokens.map(shellQuote).join(' ');
}

function localDefaultShell(platform: NodeJS.Platform): RemoteExecShell {
  return defaultRemoteExecShellForOs(platform === 'win32' ? 'win' : 'linux');
}

function matchMachineOs<T extends { os?: 'win' | 'mac' | 'linux'; nodeId?: string; refName?: string; name?: string }>(
  all: readonly T[],
  machine: string,
): 'win' | 'mac' | 'linux' | undefined {
  const target = classifyMachineTarget(machine);
  if (!target) return undefined;
  const matches = target.kind === 'node_id'
    ? all.filter((candidate) => candidate.nodeId === target.value || candidate.name === target.value)
    : all.filter((candidate) => candidate.refName === target.value);
  return matches.length === 1 ? matches[0]!.os : undefined;
}

function normalizeToolName(rawTool: string): string {
  return rawTool === 'shell-session1' ? SHELL_SESSION1_TOOL : rawTool;
}

async function readAllStdin(source: MachineRcuCliDeps['stdin']): Promise<string> {
  if (typeof source === 'string') return source;
  const stream = source ?? process.stdin;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function loadCredentialFromHome(
  homeDir: string,
  readFileFn: (path: string, encoding: BufferEncoding) => Promise<string>,
): Promise<DaemonCredential | null> {
  try {
    const raw = await readFileFn(join(resolve(homeDir), 'server.json'), 'utf8');
    const parsed = JSON.parse(raw) as Partial<{ serverId: string; token: string; workerUrl: string }>;
    if (!parsed.serverId || !parsed.token || !parsed.workerUrl) return null;
    return { serverUrl: parsed.workerUrl, serverId: parsed.serverId, token: parsed.token };
  } catch {
    return null;
  }
}

interface ShellSession1Payload {
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  error?: string;
  truncated?: boolean;
}

function extractShellSession1Payload(result: ComputerUseToolResult): ShellSession1Payload | null {
  const firstText = result.result?.content?.find((item) => item.type === 'text' && typeof item.text === 'string')?.text;
  if (!firstText) return null;
  try {
    const parsed = JSON.parse(firstText);
    return isPlainJsonObject(parsed) ? (parsed as ShellSession1Payload) : null;
  } catch {
    return null;
  }
}

function sanitizeBase64ForHumanOutput(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeBase64ForHumanOutput);
  }
  if (!isPlainJsonObject(value)) {
    return value;
  }
  const isImageItem = value.type === 'image';
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      isImageItem
      && key === 'data'
      && typeof entry === 'string'
      && entry.length > BASE64_TRUNCATE_IMAGE_DATA_CHARS
    ) {
      out[key] = `<base64 image omitted: ${Buffer.byteLength(entry, 'utf8')} bytes>`;
      continue;
    }
    if (
      BASE64_FIELD_NAMES.has(key)
      && typeof entry === 'string'
      && entry.length > BASE64_TRUNCATE_FIELD_CHARS
    ) {
      out[key] = `<base64 omitted: ${Buffer.byteLength(entry, 'utf8')} bytes>`;
      continue;
    }
    out[key] = sanitizeBase64ForHumanOutput(entry);
  }
  return out;
}

function writeError(
  stderr: (text: string) => void,
  stdout: (text: string) => void,
  json: boolean,
  error: string,
  extra: Record<string, unknown> = {},
): void {
  if (json) {
    stdout(`${JSON.stringify({ ok: false, error, ...extra })}\n`);
    return;
  }
  stderr(`${error}\n`);
}

function formatOutcomeError(res: ComputerUseToolResult): string {
  const detail = res.error ?? res.result?.error ?? res.diagnostic;
  if (detail) return detail;
  if (res.result?.timedOut) {
    return 'computer use request timed out on node';
  }
  switch (res.outcome) {
    case 'dispatched_no_result':
      return 'computer use request was dispatched but no result was returned; outcome is indeterminate — verify remote state before repeating';
    case 'not_dispatched':
      return 'computer use request was not dispatched';
    case 'tool_error':
      return 'computer use tool failed';
    default:
      return 'computer use call failed';
  }
}

export async function runMachineRcuCli(argv: string[], deps: MachineRcuCliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = deps.stderr ?? ((text: string) => { process.stderr.write(text); });
  const readFileFn = deps.readFile ?? ((p: string, enc: BufferEncoding) => readFile(p, enc));

  const parsed = parseRcuArgs(argv);
  if (!parsed.ok) {
    writeError(stderr, stdout, argv.includes('--json'), parsed.error);
    if (!argv.includes('--json')) stderr(`\n${usageText()}`);
    return 1;
  }

  const opts = parsed.value;
  if (opts.mode === 'help') {
    stdout(usageText());
    return 0;
  }

  if (opts.mode === 'docs') {
    const topic = opts.topic ?? 'overview';
    if (!COMPUTER_USE_DOC_TOPIC_SET.has(topic)) {
      writeError(
        stderr,
        stdout,
        opts.json,
        `unknown docs topic "${topic}". Available topics: ${COMPUTER_USE_DOC_TOPICS.join(', ')}`,
      );
      return 1;
    }
    const text = computerUseDocs(topic as ComputerUseDocTopic);
    if (opts.json) {
      stdout(`${JSON.stringify({ ok: true, topic, text })}\n`);
    } else {
      stdout(`${text}\n`);
    }
    return 0;
  }

  const machine = opts.machine!.trim();
  if (!machine) {
    writeError(stderr, stdout, opts.json, 'machine target must not be empty');
    return 1;
  }

  const normalizedTool = normalizeToolName(opts.tool!);
  if (!COMPUTER_USE_TOOL_SET.has(normalizedTool)) {
    writeError(stderr, stdout, opts.json, `unknown computer use tool "${opts.tool}". Run "imcodes rcu docs tools" for the full list.`);
    return 1;
  }
  const tool = normalizedTool as ComputerUseToolName;

  if (opts.argsJson !== undefined && opts.argsFile !== undefined) {
    writeError(stderr, stdout, opts.json, 'cannot combine --args and --args-file');
    return 1;
  }

  const hasShellPositional = opts.commandTokens.length > 0;
  if ((hasShellPositional || opts.stdin) && tool !== SHELL_SESSION1_TOOL) {
    writeError(stderr, stdout, opts.json, `positional "-- <command>" and --stdin are only supported for ${SHELL_SESSION1_TOOL}`);
    return 1;
  }
  if (hasShellPositional && opts.stdin) {
    writeError(stderr, stdout, opts.json, 'cannot combine positional "-- <command>" and --stdin');
    return 1;
  }
  if ((hasShellPositional || opts.stdin) && (opts.argsJson !== undefined || opts.argsFile !== undefined)) {
    writeError(stderr, stdout, opts.json, 'cannot combine positional "-- <command>" or --stdin with --args/--args-file');
    return 1;
  }

  let timeoutMs: number | undefined;
  if (opts.timeoutRaw !== undefined) {
    if (!/^\d+$/.test(opts.timeoutRaw)) {
      writeError(stderr, stdout, opts.json, `invalid --timeout value "${opts.timeoutRaw}" (expected positive integer ms)`);
      return 1;
    }
    const maxTimeout = computerUseMaxTimeoutMs(tool);
    const parsedTimeout = Number(opts.timeoutRaw);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout < COMPUTER_USE_MIN_TIMEOUT_MS || parsedTimeout > maxTimeout) {
      writeError(stderr, stdout, opts.json, `--timeout must be between ${COMPUTER_USE_MIN_TIMEOUT_MS} and ${maxTimeout} ms for ${tool}`);
      return 1;
    }
    timeoutMs = parsedTimeout;
  }

  const useCustomAuthority = deps.loadSharedMachineAuthority !== undefined
    || deps.participantTurnRequired !== undefined
    || deps.isOwnerTurnAuthority !== undefined;
  const turnAuthorityLoader = useCustomAuthority ? null : createSessionTurnAuthorityStateLoader({ env });
  const rawLoadSharedMachineAuthority = deps.loadSharedMachineAuthority
    ?? (async () => (await turnAuthorityLoader!()).authority);
  let authorityLoaded = false;
  let cachedAuthority: string | null = null;
  const loadSharedMachineAuthority = async (): Promise<string | null> => {
    if (!authorityLoaded) {
      cachedAuthority = await rawLoadSharedMachineAuthority();
      authorityLoaded = true;
    }
    return cachedAuthority;
  };
  const participantTurnRequired = deps.participantTurnRequired
    ?? (turnAuthorityLoader ? async () => (await turnAuthorityLoader()).isParticipantScoped : undefined);
  const isOwnerTurnAuthority = deps.isOwnerTurnAuthority
    ?? (turnAuthorityLoader
      ? async () => {
          const state = await turnAuthorityLoader();
          return !state.isParticipantScoped
            && (state.authority == null || state.actorKind === SHARED_MACHINE_AUTHORITY_ACTOR_KIND.OWNER);
        }
      : undefined);
  const refreshSharedMachineAuthority = deps.refreshSharedMachineAuthority
    ?? (useCustomAuthority ? undefined : createSessionSharedMachineAuthorityRefresher({ env }));

  const rawLoadCredential = opts.home
    ? () => loadCredentialFromHome(opts.home!, readFileFn)
    : (deps.loadCredential ?? loadDaemonCredential);
  let credentialLoaded = false;
  let cachedCredential: DaemonCredential | null = null;
  const loadCredential = async (): Promise<DaemonCredential | null> => {
    if (!credentialLoaded) {
      cachedCredential = await rawLoadCredential();
      credentialLoaded = true;
    }
    return cachedCredential;
  };

  let cachedListEntry: { authorityKey: string; items: MachineListItem[] } | null = null;
  const baseListMachines = deps.listMachines ?? clientListMachines;
  const cachedListMachines: typeof clientListMachines = async (listOpts) => {
    const authorityKey = listOpts.sharedMachineAuthority ?? '';
    if (cachedListEntry && cachedListEntry.authorityKey === authorityKey && !listOpts.signal?.aborted) {
      return cachedListEntry.items;
    }
    const items = await baseListMachines(listOpts);
    cachedListEntry = { authorityKey, items };
    return items;
  };

  const machineDepsFactory = deps.createDaemonMachineToolDeps ?? createDaemonMachineToolDeps;
  const machineDeps = machineDepsFactory({
    loadCredential,
    listMachines: cachedListMachines,
    ...(deps.localComputerUseCall ? { localComputerUseCall: deps.localComputerUseCall } : {}),
    loadSharedMachineAuthority,
    ...(refreshSharedMachineAuthority ? { refreshSharedMachineAuthority } : {}),
    ...(participantTurnRequired ? { participantTurnRequired } : {}),
    ...(isOwnerTurnAuthority ? { isOwnerTurnAuthority } : {}),
  });

  if (!machineDeps.computerUseCall) {
    writeError(stderr, stdout, opts.json, 'computer use transport is unavailable');
    return 1;
  }

  let toolArgs: Record<string, unknown> = {};
  if (opts.argsJson !== undefined) {
    const res = parseJsonObjectArguments(opts.argsJson, '--args');
    if (!res.ok) {
      writeError(stderr, stdout, opts.json, res.error);
      return 1;
    }
    toolArgs = res.value;
  } else if (opts.argsFile !== undefined) {
    let rawFile: string;
    try {
      rawFile = await readFileFn(opts.argsFile, 'utf8');
    } catch (err) {
      writeError(stderr, stdout, opts.json, `failed to read --args-file "${opts.argsFile}": ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const res = parseJsonObjectArguments(rawFile, '--args-file');
    if (!res.ok) {
      writeError(stderr, stdout, opts.json, res.error);
      return 1;
    }
    toolArgs = res.value;
  } else if (hasShellPositional) {
    let targetShell: RemoteExecShell = defaultRemoteExecShellForOs(undefined);
    if (opts.commandTokens.length > 1) {
      const localShell = localDefaultShell(deps.platform ?? process.platform);
      if (isLocalComputerUseAlias(machine)) {
        targetShell = localShell;
      } else if (deps.createDaemonMachineToolDeps && !deps.listMachines) {
        if (machineDeps.listMachines) {
          try {
            const summaries = await machineDeps.listMachines({
              includeOffline: true,
              ...(deps.signal ? { signal: deps.signal } : {}),
            });
            targetShell = defaultRemoteExecShellForOs(matchMachineOs(summaries, machine));
          } catch (err) {
            writeError(stderr, stdout, opts.json, err instanceof Error ? err.message : String(err));
            return 1;
          }
        }
      } else {
        let creds: DaemonCredential | null;
        try {
          creds = await loadCredential();
        } catch (err) {
          writeError(stderr, stdout, opts.json, err instanceof Error ? err.message : String(err));
          return 1;
        }
        if (creds?.serverId && machine === creds.serverId) {
          targetShell = localShell;
        } else if (creds) {
          let activeAuthority: string | null;
          try {
            activeAuthority = await loadSharedMachineAuthority();
          } catch (err) {
            writeError(stderr, stdout, opts.json, err instanceof Error ? err.message : String(err));
            return 1;
          }
          const fetchList = (authority: string | null) => cachedListMachines({
            serverUrl: creds!.serverUrl,
            sourceServerId: creds!.serverId,
            sourceToken: creds!.token,
            ...(authority ? { sharedMachineAuthority: authority } : {}),
            includeOffline: true,
            ...(deps.signal ? { signal: deps.signal } : {}),
          });
          let items: MachineListItem[];
          try {
            items = await fetchList(activeAuthority);
          } catch (err) {
            if (
              activeAuthority
              && err instanceof MachineControlPlaneError
              && err.kind === 'http_status'
              && err.details?.status === 403
              && classifyAuthorityDenial(err) === 'confirmed_turn_invalidation'
              && refreshSharedMachineAuthority
            ) {
              const refreshed = await refreshSharedMachineAuthority(activeAuthority);
              if (refreshed.retry) {
                cachedAuthority = refreshed.authority;
                authorityLoaded = true;
                activeAuthority = refreshed.authority;
                try {
                  items = await fetchList(activeAuthority);
                } catch (retryErr) {
                  writeError(stderr, stdout, opts.json, retryErr instanceof Error ? retryErr.message : String(retryErr));
                  return 1;
                }
              } else {
                writeError(stderr, stdout, opts.json, err.message);
                return 1;
              }
            } else {
              writeError(stderr, stdout, opts.json, err instanceof Error ? err.message : String(err));
              return 1;
            }
          }
          targetShell = defaultRemoteExecShellForOs(matchMachineOs(items, machine));
        }
      }
    }
    toolArgs = { command: formatShellSession1CommandTokens(opts.commandTokens, targetShell) };
  } else if (opts.stdin) {
    let stdinCommand: string;
    try {
      stdinCommand = await readAllStdin(deps.stdin);
    } catch (err) {
      writeError(stderr, stdout, opts.json, `failed to read stdin: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (!stdinCommand.trim()) {
      writeError(stderr, stdout, opts.json, 'shell_session1 command from --stdin is empty');
      return 1;
    }
    toolArgs = { command: stdinCommand };
  }

  const serializedArgsBytes = Buffer.byteLength(JSON.stringify(toolArgs), 'utf8');
  if (serializedArgsBytes > COMPUTER_USE_MAX_ARGUMENT_BYTES) {
    writeError(
      stderr,
      stdout,
      opts.json,
      `arguments exceed max size (${serializedArgsBytes} > ${COMPUTER_USE_MAX_ARGUMENT_BYTES} bytes)`,
    );
    return 1;
  }

  let outcomeRes: ComputerUseToolResult;
  try {
    outcomeRes = await machineDeps.computerUseCall({
      machine,
      tool,
      arguments: toolArgs,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    });
  } catch (err) {
    writeError(stderr, stdout, opts.json, err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (outcomeRes.outcome === 'dispatched_no_result') {
    const error = formatOutcomeError(outcomeRes);
    writeError(stderr, stdout, opts.json, error, {
      outcome: outcomeRes.outcome,
      ...(outcomeRes.reason ? { reason: outcomeRes.reason } : {}),
      ...(outcomeRes.result ? { result: outcomeRes.result } : {}),
    });
    return 125;
  }

  if (outcomeRes.outcome !== 'completed' || outcomeRes.result?.ok === false) {
    const error = formatOutcomeError(outcomeRes);
    const shellPayload = tool === SHELL_SESSION1_TOOL ? extractShellSession1Payload(outcomeRes) : null;
    if (opts.json) {
      stdout(`${JSON.stringify({
        ok: false,
        outcome: outcomeRes.outcome,
        ...(outcomeRes.reason ? { reason: outcomeRes.reason } : {}),
        error,
        ...(outcomeRes.diagnostic ? { diagnostic: outcomeRes.diagnostic } : {}),
        ...(outcomeRes.result ? { result: outcomeRes.result } : {}),
      })}\n`);
    } else {
      if (shellPayload?.stdout) stdout(shellPayload.stdout);
      if (shellPayload?.stderr) stderr(shellPayload.stderr);
      stderr(`${error}\n`);
    }
    return shellPayload?.timedOut || outcomeRes.result?.timedOut ? 124 : 1;
  }

  if (tool === SHELL_SESSION1_TOOL) {
    const shellPayload = extractShellSession1Payload(outcomeRes);
    if (opts.json) {
      stdout(`${JSON.stringify({ ok: true, outcome: outcomeRes.outcome, result: outcomeRes.result })}\n`);
    } else if (shellPayload) {
      if (shellPayload.stdout) stdout(shellPayload.stdout);
      if (shellPayload.stderr) stderr(shellPayload.stderr);
      if (shellPayload.error) stderr(`${shellPayload.error}\n`);
    } else {
      stdout(`${JSON.stringify(sanitizeBase64ForHumanOutput(outcomeRes.result), null, 2)}\n`);
    }
    if (shellPayload?.timedOut) return 124;
    if (typeof shellPayload?.exitCode === 'number' && Number.isInteger(shellPayload.exitCode)) {
      return shellPayload.exitCode >= 0 && shellPayload.exitCode <= 255 ? shellPayload.exitCode : 1;
    }
    return 0;
  }

  if (opts.json) {
    stdout(`${JSON.stringify({ ok: true, outcome: outcomeRes.outcome, result: outcomeRes.result })}\n`);
  } else {
    stdout(`${JSON.stringify(sanitizeBase64ForHumanOutput(outcomeRes.result), null, 2)}\n`);
  }
  return 0;
}
