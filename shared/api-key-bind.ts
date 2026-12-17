import { INSTALLER_MIRROR_NPM_REGISTRY } from './installer-contract.js';

export const API_KEY_SCOPE_FULL = 'full' as const;
export const API_KEY_SCOPE_BIND_ONLY = 'bind_only' as const;
export const API_KEY_SCOPES = [API_KEY_SCOPE_FULL, API_KEY_SCOPE_BIND_ONLY] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export const BIND_ROUTE_PREFIX = '/api/bind' as const;
export const EPHEMERAL_BIND_TOKEN_SUBROUTE = '/ephemeral-token' as const;
export const EPHEMERAL_BIND_TOKEN_ROUTE = `${BIND_ROUTE_PREFIX}${EPHEMERAL_BIND_TOKEN_SUBROUTE}` as const;
export const EPHEMERAL_BIND_TOKEN_TTL_SECONDS = 10 * 60;
export const USER_API_KEYS_ROUTE = '/api/auth/user/me/keys' as const;

export function userApiKeyBindCredentialRoute(keyId: string): string {
  return `${USER_API_KEYS_ROUTE}/${encodeURIComponent(keyId)}/bind-credential`;
}

export interface ApiKeyBindCandidate {
  revokedAt: number | null;
  graceExpiresAt?: number | null;
  canCopyBindCommand?: boolean;
}

/** Return true when a listed API key can supply its decrypted bind-only credential on demand. */
export function isApiKeyCopyEligible(key: ApiKeyBindCandidate, now = Date.now()): boolean {
  if (key.revokedAt) return false;
  if (key.graceExpiresAt != null && key.graceExpiresAt <= now) return false;
  return Boolean(key.canCopyBindCommand);
}

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return value === API_KEY_SCOPE_FULL || value === API_KEY_SCOPE_BIND_ONLY;
}

export function normalizeApiKeyScope(value: unknown): ApiKeyScope {
  return value === API_KEY_SCOPE_BIND_ONLY ? API_KEY_SCOPE_BIND_ONLY : API_KEY_SCOPE_FULL;
}

export const DAEMON_INSTALL_UNIX_COMMAND = 'curl -fsSL https://im.codes/install.sh | bash';
export const DAEMON_INSTALL_WINDOWS_COMMAND = 'irm https://im.codes/install.ps1 | iex';
export const DAEMON_INSTALL_NPM_COMMAND = 'npm install -g imcodes';
export const NPM_TENCENT_MIRROR_REGISTRY = INSTALLER_MIRROR_NPM_REGISTRY;

export interface DaemonBindCommands {
  bindUrl: string;
  unixInstallOnly: string;
  windowsInstallOnly: string;
  unixInstallBind: string;
  windowsInstallBind: string;
  bindOnly: string;
  npmFallback: string;
  npmInstallBind: string;
  npmMirrorInstallBind: string;
}

/** Build copyable daemon install+bind commands from a bind URL. */
export function buildDaemonBindCommands(bindUrl: string): DaemonBindCommands {
  return {
    bindUrl,
    unixInstallOnly: DAEMON_INSTALL_UNIX_COMMAND,
    windowsInstallOnly: DAEMON_INSTALL_WINDOWS_COMMAND,
    unixInstallBind: `${DAEMON_INSTALL_UNIX_COMMAND} && imcodes bind ${bindUrl}`,
    windowsInstallBind: `${DAEMON_INSTALL_WINDOWS_COMMAND}; imcodes bind ${bindUrl}`,
    bindOnly: `imcodes bind ${bindUrl}`,
    npmFallback: DAEMON_INSTALL_NPM_COMMAND,
    npmInstallBind: `${DAEMON_INSTALL_NPM_COMMAND} && imcodes bind ${bindUrl}`,
    npmMirrorInstallBind: `${DAEMON_INSTALL_NPM_COMMAND} --registry=${NPM_TENCENT_MIRROR_REGISTRY} && imcodes bind ${bindUrl}`,
  };
}
