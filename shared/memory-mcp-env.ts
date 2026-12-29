import { HOOK_SESSION_CREDENTIAL_ENV } from './hook-session-credential.js';
import { IMCODES_HOME_ENV } from './imcodes-home-env.js';
import { SESSION_RESOURCE_OWNER_ENV } from './session-resource-lifecycle.js';

export const IMCODES_DAEMON_USER_ID_ENV = 'IMCODES_DAEMON_USER_ID';
export const IMCODES_DAEMON_NAMESPACE_ENV = 'IMCODES_DAEMON_NAMESPACE';
export const IMCODES_DAEMON_SESSION_NAME_ENV = 'IMCODES_DAEMON_SESSION_NAME';
/** Optional write-attribution identity for supervised provider helpers. */
export const IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV = 'IMCODES_DAEMON_SOURCE_SESSION_NAME';
export const IMCODES_DAEMON_PROJECT_NAME_ENV = 'IMCODES_DAEMON_PROJECT_NAME';
export const IMCODES_DAEMON_PROJECT_ROOT_ENV = 'IMCODES_DAEMON_PROJECT_ROOT';
export const IMCODES_DAEMON_SERVER_ID_ENV = 'IMCODES_DAEMON_SERVER_ID';
export const IMCODES_DAEMON_PROVIDER_ID_ENV = 'IMCODES_DAEMON_PROVIDER_ID';
export const IMCODES_MCP_TOOL_CATALOG_MODE_ENV = 'IMCODES_MCP_TOOL_CATALOG_MODE';

export const MEMORY_MCP_ENV_KEYS = {
  USER_ID: IMCODES_DAEMON_USER_ID_ENV,
  NAMESPACE: IMCODES_DAEMON_NAMESPACE_ENV,
  SESSION_NAME: IMCODES_DAEMON_SESSION_NAME_ENV,
  SOURCE_SESSION_NAME: IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV,
  PROJECT_NAME: IMCODES_DAEMON_PROJECT_NAME_ENV,
  PROJECT_ROOT: IMCODES_DAEMON_PROJECT_ROOT_ENV,
  SERVER_ID: IMCODES_DAEMON_SERVER_ID_ENV,
  PROVIDER_ID: IMCODES_DAEMON_PROVIDER_ID_ENV,
  TOOL_CATALOG_MODE: IMCODES_MCP_TOOL_CATALOG_MODE_ENV,
  SESSION_INSTANCE_ID: SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID,
  RUNTIME_EPOCH: SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH,
  HOOK_CREDENTIAL: HOOK_SESSION_CREDENTIAL_ENV,
} as const;

export const MEMORY_MCP_IDENTITY_ENV_KEYS = [
  IMCODES_DAEMON_USER_ID_ENV,
  IMCODES_DAEMON_NAMESPACE_ENV,
  IMCODES_DAEMON_SESSION_NAME_ENV,
  IMCODES_DAEMON_SOURCE_SESSION_NAME_ENV,
  IMCODES_DAEMON_PROJECT_NAME_ENV,
  IMCODES_DAEMON_PROJECT_ROOT_ENV,
  IMCODES_DAEMON_SERVER_ID_ENV,
  IMCODES_DAEMON_PROVIDER_ID_ENV,
  SESSION_RESOURCE_OWNER_ENV.SESSION_INSTANCE_ID,
  SESSION_RESOURCE_OWNER_ENV.RUNTIME_EPOCH,
  HOOK_SESSION_CREDENTIAL_ENV,
] as const;

export type MemoryMcpIdentityEnvKey = typeof MEMORY_MCP_IDENTITY_ENV_KEYS[number];
export type MemoryMcpEnvSource = Record<string, string | undefined>;

// IMCODES_HOME rides along so the MCP server (a separate process) reads the same state directory as the daemon that launched it.
const SAFE_PASSTHROUGH_ENV_KEYS = ['PATH', 'HOME', 'NODE_OPTIONS', IMCODES_HOME_ENV] as const;
/**
 * Minimal non-secret Windows OS runtime baseline env keys required for bundled
 * Node 24 CryptoAPI/CSPRNG startup under `env_clear()` MCP hosts (e.g. Doubao).
 * Kept separate from SAFE_PASSTHROUGH_ENV_KEYS so POSIX builders and
 * `withMemoryMcpSessionEnv()` remain unchanged.
 */
export const WINDOWS_MCP_RUNTIME_BASELINE_ENV_KEYS = [
  'SystemRoot',
  'WINDIR',
  'SystemDrive',
  'ComSpec',
  'TEMP',
  'TMP',
] as const;
const MEMORY_MCP_CONFIG_ENV_KEYS = [IMCODES_MCP_TOOL_CATALOG_MODE_ENV] as const;

export type MemoryMcpEnvInput = Partial<Record<MemoryMcpIdentityEnvKey, string | null | undefined>>;

function assignIfPresent(target: Record<string, string>, key: string, value: string | null | undefined): void {
  const trimmed = value?.trim();
  if (trimmed) target[key] = trimmed;
}

export function buildMemoryMcpServerEnv(
  identity: MemoryMcpEnvInput,
  sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_PASSTHROUGH_ENV_KEYS) {
    assignIfPresent(env, key, sourceEnv[key]);
  }
  for (const key of MEMORY_MCP_IDENTITY_ENV_KEYS) {
    assignIfPresent(env, key, identity[key]);
  }
  return env;
}

export function isMemoryMcpAllowedEnvKey(key: string): boolean {
  return (SAFE_PASSTHROUGH_ENV_KEYS as readonly string[]).includes(key)
    || (WINDOWS_MCP_RUNTIME_BASELINE_ENV_KEYS as readonly string[]).includes(key)
    || (MEMORY_MCP_CONFIG_ENV_KEYS as readonly string[]).includes(key)
    || (MEMORY_MCP_IDENTITY_ENV_KEYS as readonly string[]).includes(key);
}
