import { existsSync as nodeExistsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionConfig } from '../transport-provider.js';
import { IMCODES_MCP_PARENT_PID_ENV } from '../../daemon/mcp-stdio-lifecycle.js';
import { IMCODES_SESSION_ENV } from '../../../shared/imcodes-send.js';
import { HOOK_SESSION_CREDENTIAL_ENV } from '../../../shared/hook-session-credential.js';
import {
  buildMemoryMcpServerEnv,
  IMCODES_DAEMON_NAMESPACE_ENV,
  IMCODES_DAEMON_PROJECT_NAME_ENV,
  IMCODES_DAEMON_PROJECT_ROOT_ENV,
  IMCODES_DAEMON_SERVER_ID_ENV,
  IMCODES_DAEMON_PROVIDER_ID_ENV,
  IMCODES_DAEMON_SESSION_NAME_ENV,
  IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV,
  IMCODES_DAEMON_USER_ID_ENV,
  IMCODES_MCP_TOOL_CATALOG_MODE_ENV,
  MEMORY_MCP_IDENTITY_ENV_KEYS,
  WINDOWS_MCP_RUNTIME_BASELINE_ENV_KEYS,
} from '../../../shared/memory-mcp-env.js';
import { SESSION_RESOURCE_OWNER_ENV } from '../../../shared/session-resource-lifecycle.js';
import { IMCODES_MEMORY_MCP_SERVER_NAME } from '../../../shared/memory-mcp-server-name.js';
import { imcodesStateDirEnv } from '../../util/imcodes-state-dir.js';
import {
  MCP_TOOL_CATALOG_MODES,
  type McpToolCatalogMode,
} from '../../../shared/mcp-tool-discovery.js';
import {
  LEGACY_DAEMON_LOCAL_USER_ID,
  normalizeDaemonLocalMemoryNamespace,
} from '../../../shared/memory-namespace.js';

export const IMCODES_MEMORY_MCP_COMMAND = 'imcodes';
export const IMCODES_MEMORY_MCP_ARGS = ['memory', 'mcp'] as const;
export const IMCODES_MEMORY_MCP_POSIX_SHELL = '/bin/sh';
export const IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL = 'sh';

/**
 * The shape every real MCP launch actually uses.
 *
 * The memory server guards against being orphaned by comparing its parent
 * against the one it observed at startup. That cannot see a parent which died
 * before the server's first instruction: the very first `process.ppid` it
 * reads is already the reparent target, so every later read matches it and the
 * guard can never fire. Only the spawner can settle that, by declaring who it
 * is -- so on POSIX the launch is an exec-preserving shell that captures its
 * own parent (the MCP client) and then BECOMES the server:
 *
 *   /bin/sh -c 'IMCODES_MCP_PARENT_PID=$PPID exec "$0" "$@"' imcodes memory mcp
 *
 * `exec` matters: no shell survives, so stdio, exit status and signal delivery
 * stay exactly as they were without a wrapper.
 *
 * This NARROWS the undeclared window from "the server's own module evaluation"
 * (Node boot, tens of milliseconds) to "before the wrapper shell starts"
 * (about a millisecond). It does not CLOSE it, and no userspace wrapper can:
 * a wrapper stopped before it reads `$PPID` observes the reparent target too.
 * Closing it needs an OS parent-death primitive -- `prctl(PR_SET_PDEATHSIG)`,
 * kqueue `NOTE_EXIT`, a Windows Job Object -- none reachable from plain Node.
 *
 * Windows keeps the direct launch: it has no `exec`, so any wrapper there
 * would leave an intermediate process between the client and the server and
 * break signal/exit-code fidelity. It therefore keeps the module-evaluation
 * snapshot only, and is not narrowed.
 */
const POSIX_PARENT_PID_WRAPPER_SCRIPT = `${IMCODES_MCP_PARENT_PID_ENV}=$PPID exec "$0" "$@"`;
const NODE_EXECUTABLE_BASENAME_RE = /^node(?:\.exe)?$/i;
const IMCODES_EXECUTABLE_BASENAME_RE = /^imcodes(?:\.(?:cmd|exe|bat))?$/i;
const COMPILED_CLI_ENTRY_PATH_RE = /(?:^|[\\/])dist[\\/](?:src[\\/])?index\.js$/i;

export interface ImcodesMemoryMcpLaunchSpec {
  command: string;
  args: string[];
}

export interface ResolveImcodesMemoryMcpLaunchOptions {
  platform?: NodeJS.Platform;
  execPath?: string;
  moduleUrl?: string;
  cliEntryPath?: string;
  existsSync?: (filePath: string) => boolean;
  /** @deprecated No longer needed: all compiled POSIX and Windows installs use absolute `[execPath, cliEntryPath]`. */
  isBundledRuntime?: boolean;
}

function basenameAnyPlatform(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function isUsableNodeExecutable(execPath: string): boolean {
  const trimmed = execPath.trim();
  if (!trimmed) return false;
  return NODE_EXECUTABLE_BASENAME_RE.test(basenameAnyPlatform(trimmed));
}

function isCompiledCliEntryPath(filePath: string): boolean {
  return COMPILED_CLI_ENTRY_PATH_RE.test(filePath.trim());
}

function isImcodesCommandPath(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  return IMCODES_EXECUTABLE_BASENAME_RE.test(basenameAnyPlatform(trimmed));
}

function isInnerImcodesMemoryMcpInvocation(command: unknown, args: readonly unknown[]): boolean {
  if (typeof command !== 'string') return false;
  const expectedTail = IMCODES_MEMORY_MCP_ARGS;
  if (args.length === expectedTail.length
    && args.every((arg, index) => arg === expectedTail[index])) {
    return isImcodesCommandPath(command);
  }
  if (args.length === expectedTail.length + 1
    && typeof args[0] === 'string'
    && expectedTail.every((token, index) => args[index + 1] === token)) {
    return isUsableNodeExecutable(command) && isCompiledCliEntryPath(args[0]);
  }
  return false;
}

function defaultCompiledCliEntryPath(moduleUrl: string): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), '..', '..', 'index.js');
}

/**
 * Resolve the concrete launch command/argv for `imcodes memory mcp`.
 *
 * - On Windows (`win32`), whenever the compiled daemon CLI entry (`dist/src/index.js`)
 *   exists on disk and `process.execPath` is a usable Node binary, invoke `node.exe`
 *   directly with `[cliEntryPath, 'memory', 'mcp']` so bundled `daemon-runtime`
 *   installs work with zero PATH dependency and zero `.cmd` shell-escaping issues.
 * - On POSIX (`darwin`/`linux`), always preserve the `exec`-based `/bin/sh -c` parent-PID
 *   orphan-protection wrapper (absolute path so ACP clients like Doubao that reject bare
 *   executable names accept `session/new`). Whenever the compiled daemon CLI entry (`dist/src/index.js`)
 *   exists on disk and `process.execPath` is a usable Node binary (bundled `daemon-runtime`
 *   AND global `npm i -g imcodes` installs alike), pass `[execPath, cliEntryPath, 'memory', 'mcp']`
 *   as `"$0" "$@"` so minimal `launchd`/`systemd` PATHs work and spaces in install paths stay intact.
 *   Uncompiled dev `src/` runs, missing entries, and non-Node binaries fall back to bare `imcodes`.
 */
export function resolveImcodesMemoryMcpLaunch(
  options: ResolveImcodesMemoryMcpLaunchOptions = {},
): ImcodesMemoryMcpLaunchSpec {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const exists = options.existsSync ?? nodeExistsSync;
  const candidateEntry = options.cliEntryPath !== undefined
    ? options.cliEntryPath.trim()
    : defaultCompiledCliEntryPath(options.moduleUrl ?? import.meta.url);
  const hasCompiledEntry = Boolean(
    candidateEntry
    && isCompiledCliEntryPath(candidateEntry)
    && exists(candidateEntry),
  );
  const hasNodeExec = isUsableNodeExecutable(execPath);

  if (platform === 'win32') {
    if (hasCompiledEntry && hasNodeExec) {
      return {
        command: execPath,
        args: [candidateEntry, ...IMCODES_MEMORY_MCP_ARGS],
      };
    }
    return {
      command: IMCODES_MEMORY_MCP_COMMAND,
      args: [...IMCODES_MEMORY_MCP_ARGS],
    };
  }

  const inner: string[] = (hasCompiledEntry && hasNodeExec)
    ? [execPath, candidateEntry, ...IMCODES_MEMORY_MCP_ARGS]
    : [IMCODES_MEMORY_MCP_COMMAND, ...IMCODES_MEMORY_MCP_ARGS];
  return {
    command: IMCODES_MEMORY_MCP_POSIX_SHELL,
    args: ['-c', POSIX_PARENT_PID_WRAPPER_SCRIPT, ...inner],
  };
}

const DEFAULT_IMCODES_MEMORY_MCP_LAUNCH = resolveImcodesMemoryMcpLaunch();

export const IMCODES_MEMORY_MCP_LAUNCH_COMMAND = DEFAULT_IMCODES_MEMORY_MCP_LAUNCH.command;

export const IMCODES_MEMORY_MCP_LAUNCH_ARGS: readonly string[] = DEFAULT_IMCODES_MEMORY_MCP_LAUNCH.args;

/**
 * True for an entry this daemon owns, in direct, node-script, or POSIX-wrapped shape.
 *
 * Configs written before the wrapper or bundled-runtime resolution existed still name
 * the bare `imcodes` command (or a prior `daemon-runtime/releases/<ver>` path) and must
 * keep being recognised -- otherwise writers would append duplicates instead of
 * upgrading in place.
 */
export function isImcodesMemoryMcpLaunch(command: unknown, args: unknown): boolean {
  if (typeof command !== 'string' || !Array.isArray(args)) return false;
  if (
    command === IMCODES_MEMORY_MCP_LAUNCH_COMMAND
    && args.length === IMCODES_MEMORY_MCP_LAUNCH_ARGS.length
    && args.every((arg, index) => arg === IMCODES_MEMORY_MCP_LAUNCH_ARGS[index])
  ) {
    return true;
  }
  if (isInnerImcodesMemoryMcpInvocation(command, args)) {
    return true;
  }
  if (
    (command === IMCODES_MEMORY_MCP_POSIX_SHELL || command === IMCODES_MEMORY_MCP_LEGACY_POSIX_SHELL)
    && args.length >= 4
    && args[0] === '-c'
    && args[1] === POSIX_PARENT_PID_WRAPPER_SCRIPT
  ) {
    return isInnerImcodesMemoryMcpInvocation(args[2], args.slice(3));
  }
  return false;
}
// Was a local copy of the sentinel that shared/memory-namespace.ts already
// exports. Four such copies existed, which is how the two halves of the
// register/resolve invariant came to disagree in the first place.
const DAEMON_LOCAL_MEMORY_USER_ID = LEGACY_DAEMON_LOCAL_USER_ID;

export interface DefaultMcpServerConfig {
  type: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface DefaultMcpServerOptions {
  /**
   * Managed providers default to a complete initial standard tools/list. A
   * provider may opt into dynamic publication only when its client owns a
   * proven tools/list_changed -> complete paginated tools/list refresh loop.
   */
  toolCatalogMode?: McpToolCatalogMode;
  /** Override target platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override host process env source for Windows OS baseline extraction (defaults to `process.env`). */
  processEnv?: Readonly<Record<string, string | undefined>>;
}

export interface AcpMcpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function findNonEmptyWindowsEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const exact = stringValue(env[key]);
  if (exact) return exact;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() !== target) continue;
    const trimmed = stringValue(v);
    if (trimmed) return trimmed;
  }
  return undefined;
}

/**
 * Build minimal non-secret Windows OS runtime baseline env vars so `env_clear()`
 * MCP hosts (e.g. Doubao's `doubao_mcp_helper.exe`) let bundled Node 24 load
 * CryptoAPI (`bcryptprimitives.dll`) instead of crashing in `ncrypto::CSPRNG`.
 * Returns `{}` on non-Windows platforms.
 */
export function buildWindowsMcpRuntimeBaselineEnv(
  platform: NodeJS.Platform = process.platform,
  processEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  if (platform !== 'win32') return {};
  const baseline: Record<string, string> = {};
  for (const key of WINDOWS_MCP_RUNTIME_BASELINE_ENV_KEYS) {
    const value = findNonEmptyWindowsEnvValue(processEnv, key);
    if (value) baseline[key] = value;
  }
  if (!baseline.SystemRoot && baseline.WINDIR) {
    baseline.SystemRoot = baseline.WINDIR;
  } else if (!baseline.WINDIR && baseline.SystemRoot) {
    baseline.WINDIR = baseline.SystemRoot;
  }
  return baseline;
}

function projectNameFromSessionName(sessionName: string | undefined): string | undefined {
  if (!sessionName?.startsWith('deck_')) return undefined;
  const rest = sessionName.slice('deck_'.length);
  if (rest.startsWith('sub_')) return undefined;
  const idx = rest.lastIndexOf('_');
  if (idx <= 0) return undefined;
  return rest.slice(0, idx) || undefined;
}

/**
 * The namespace this MCP server RESOLVES memory handles under. Shares one helper
 * with handle registration (see normalizeDaemonLocalMemoryNamespace): when only
 * this side filled in the daemon-local owner, every injected handle was registered
 * under a different namespace and redeemed to nothing.
 */
function namespaceForMcp(config: SessionConfig): SessionConfig['contextNamespace'] {
  const serialized = stringValue(config.env?.[IMCODES_DAEMON_NAMESPACE_ENV]);
  const namespace = config.contextNamespace ?? (serialized ? JSON.parse(serialized) as SessionConfig['contextNamespace'] : undefined);
  if (!namespace) return undefined;
  return normalizeDaemonLocalMemoryNamespace(namespace);
}

function buildIdentityEnv(config: SessionConfig): Record<string, string> {
  const namespace = namespaceForMcp(config);
  const sessionName = stringValue(config.sessionName)
    ?? stringValue(config.env?.[IMCODES_SESSION_ENV])
    ?? stringValue(config.env?.[IMCODES_DAEMON_SESSION_NAME_ENV]);
  return buildMemoryMcpServerEnv({
    [IMCODES_DAEMON_USER_ID_ENV]: namespace?.userId ?? stringValue(config.env?.[IMCODES_DAEMON_USER_ID_ENV]) ?? DAEMON_LOCAL_MEMORY_USER_ID,
    [IMCODES_DAEMON_NAMESPACE_ENV]: namespace ? JSON.stringify(namespace) : undefined,
    [IMCODES_DAEMON_SESSION_NAME_ENV]: sessionName,
    [IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV]: stringValue(config.env?.[IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV]),
    [IMCODES_DAEMON_PROJECT_NAME_ENV]: stringValue(config.projectName) ?? stringValue(config.env?.[IMCODES_DAEMON_PROJECT_NAME_ENV]) ?? projectNameFromSessionName(sessionName),
    [IMCODES_DAEMON_PROJECT_ROOT_ENV]: stringValue(config.cwd),
    [IMCODES_DAEMON_SERVER_ID_ENV]: stringValue(config.serverId) ?? stringValue(config.env?.[IMCODES_DAEMON_SERVER_ID_ENV]),
    [IMCODES_DAEMON_PROVIDER_ID_ENV]: stringValue(config.providerId) ?? stringValue(config.env?.[IMCODES_DAEMON_PROVIDER_ID_ENV]),
    [SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]: stringValue(config.sessionInstanceId) ?? stringValue(config.env?.[SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID]),
    [SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]: stringValue(config.runtimeEpoch) ?? stringValue(config.env?.[SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH]),
    [HOOK_SESSION_CREDENTIAL_ENV]: stringValue(config.env?.[HOOK_SESSION_CREDENTIAL_ENV]),
  });
}

/** Carry the daemon-owned binding through every provider's per-session state. */
export function withMemoryMcpSessionEnv(config: SessionConfig): SessionConfig {
  if (!stringValue(config.sessionName) && !stringValue(config.env?.[IMCODES_SESSION_ENV])) return config;
  const env = getDefaultMcpServers(config)[IMCODES_MEMORY_MCP_SERVER_NAME].env;
  const identity = Object.fromEntries(Object.entries(env).filter(([key]) =>
    (MEMORY_MCP_IDENTITY_ENV_KEYS as readonly string[]).includes(key) || key === IMCODES_MCP_TOOL_CATALOG_MODE_ENV));
  const nextEnv: Record<string, string> = {
    ...config.env,
    ...identity,
    [IMCODES_SESSION_ENV]: env[IMCODES_DAEMON_SESSION_NAME_ENV],
  };
  if (!identity[HOOK_SESSION_CREDENTIAL_ENV]) {
    delete nextEnv[HOOK_SESSION_CREDENTIAL_ENV];
  }
  return { ...config, env: nextEnv };
}

export function getDefaultMcpServers(
  config: SessionConfig,
  options: DefaultMcpServerOptions = {},
): Record<string, DefaultMcpServerConfig> {
  const toolCatalogMode = options.toolCatalogMode ?? MCP_TOOL_CATALOG_MODES.STATIC_FULL;
  const platform = options.platform ?? process.platform;
  const processEnv = options.processEnv ?? process.env;
  const launch = resolveImcodesMemoryMcpLaunch();
  return {
    [IMCODES_MEMORY_MCP_SERVER_NAME]: {
      type: 'stdio',
      command: launch.command,
      args: [...launch.args],
      env: {
        ...buildWindowsMcpRuntimeBaselineEnv(platform, processEnv),
        ...buildIdentityEnv(config),
        // The raw passthrough may be relative to the daemon's cwd; the MCP child gets the resolved directory.
        ...imcodesStateDirEnv(),
        [IMCODES_MCP_TOOL_CATALOG_MODE_ENV]: toolCatalogMode,
      },
    },
  };
}

export function getDefaultAcpMcpServers(
  config: SessionConfig,
  options: DefaultMcpServerOptions = {},
): AcpMcpServerConfig[] {
  const server = getDefaultMcpServers(config, options)[IMCODES_MEMORY_MCP_SERVER_NAME];
  return [{
    name: IMCODES_MEMORY_MCP_SERVER_NAME,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }];
}
