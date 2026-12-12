export const API_KEY_SCOPE_FULL = 'full' as const;
export const API_KEY_SCOPE_BIND_ONLY = 'bind_only' as const;
export const API_KEY_SCOPES = [API_KEY_SCOPE_FULL, API_KEY_SCOPE_BIND_ONLY] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export function isApiKeyScope(value: unknown): value is ApiKeyScope {
  return value === API_KEY_SCOPE_FULL || value === API_KEY_SCOPE_BIND_ONLY;
}

export function normalizeApiKeyScope(value: unknown): ApiKeyScope {
  return value === API_KEY_SCOPE_BIND_ONLY ? API_KEY_SCOPE_BIND_ONLY : API_KEY_SCOPE_FULL;
}

export interface DaemonBindCommands {
  bindUrl: string;
  unixInstallBind: string;
  windowsInstallBind: string;
  bindOnly: string;
  npmFallback: string;
  npmInstallBind: string;
  npmMirrorInstallBind: string;
}

export const NPM_TENCENT_MIRROR_REGISTRY = 'https://mirrors.cloud.tencent.com/npm/';

/** Build copyable daemon install+bind commands from a bind URL. */
export function buildDaemonBindCommands(bindUrl: string): DaemonBindCommands {
  return {
    bindUrl,
    unixInstallBind: `curl -fsSL https://im.codes/install.sh | bash && imcodes bind ${bindUrl}`,
    windowsInstallBind: `irm https://im.codes/install.ps1 | iex; imcodes bind ${bindUrl}`,
    bindOnly: `imcodes bind ${bindUrl}`,
    npmFallback: 'npm install -g imcodes',
    npmInstallBind: `npm install -g imcodes && imcodes bind ${bindUrl}`,
    npmMirrorInstallBind: `npm install -g imcodes --registry=${NPM_TENCENT_MIRROR_REGISTRY} && imcodes bind ${bindUrl}`,
  };
}
