export const OFFICE_ENGINES = ['onlyoffice', 'collabora', 'none'] as const;

export type OfficeEngine = (typeof OFFICE_ENGINES)[number];

export const OFFICE_ENGINE_ENV = {
  OFFICE_ENGINE: 'OFFICE_ENGINE',
  ONLYOFFICE_ENABLED: 'ONLYOFFICE_ENABLED',
  COLLABORA_ENABLED: 'COLLABORA_ENABLED',
  COLLABORA_PUBLIC_URL: 'COLLABORA_PUBLIC_URL',
  COLLABORA_INTERNAL_URL: 'COLLABORA_INTERNAL_URL',
  COLLABORA_WOPI_SECRET: 'COLLABORA_WOPI_SECRET',
  COLLABORA_WOPI_HOST_URL: 'COLLABORA_WOPI_HOST_URL',
  COLLABORA_WOPI_INTERNAL_HOST: 'COLLABORA_WOPI_INTERNAL_HOST',
  COLLABORA_WOPI_INTERNAL_PORT: 'COLLABORA_WOPI_INTERNAL_PORT',
} as const;

export const OFFICE_ENGINE_DEFAULTS = {
  COLLABORA_INTERNAL_URL: 'http://collabora:9980',
  COLLABORA_PUBLIC_PATH: '/collabora',
  COLLABORA_WOPI_INTERNAL_HOST: '127.0.0.1',
  COLLABORA_WOPI_INTERNAL_PORT: '19139',
  WOPI_API_PREFIX: '/api/wopi',
  WOPI_LOCK_TTL_MS: 30 * 60 * 1000,
  COLLABORA_DISCOVERY_CACHE_TTL_MS: 5 * 60 * 1000,
} as const;

/**
 * Capability advertised in `daemon.hello` by daemons that support strict
 * `requireExisting` + `expectedMtime`/`expectedSize`/`expectedDev`/`expectedIno`
 * preconditions on `fs.write` (using non-creating handles) and `fs.rename`.
 */
export const FS_CONDITIONAL_WRITE_CAPABILITY_V1 = 'fs.conditional_write.v1';

export interface OfficeEngineEnvLike {
  OFFICE_ENGINE?: string | null;
  ONLYOFFICE_ENABLED?: string | null;
  COLLABORA_ENABLED?: string | null;
}

function isExplicitFalse(value?: string | null): boolean {
  const norm = value?.trim().toLowerCase();
  return norm === 'false' || norm === '0';
}

function isExplicitTrue(value?: string | null): boolean {
  return value?.trim().toLowerCase() === 'true';
}

/**
 * Resolve the active Office document engine cleanly with strict enablement gating:
 * - `OFFICE_ENGINE=collabora`: `'collabora'` unless `COLLABORA_ENABLED` is explicitly `'false'`/`'0'`, else `'none'`.
 * - `OFFICE_ENGINE=onlyoffice`: `'onlyoffice'` only when `ONLYOFFICE_ENABLED === 'true'`, else `'none'`.
 * - `OFFICE_ENGINE=none` (or unknown non-empty value): `'none'`.
 * - `OFFICE_ENGINE` unset/empty: `ONLYOFFICE_ENABLED === 'true'` -> `'onlyoffice'`,
 *   else `COLLABORA_ENABLED === 'true'` -> `'collabora'`, else `'none'`.
 */
export function resolveOfficeEngine(env: OfficeEngineEnvLike): OfficeEngine {
  const explicit = env.OFFICE_ENGINE?.trim().toLowerCase();
  if (explicit) {
    if (explicit === 'collabora') {
      return isExplicitFalse(env.COLLABORA_ENABLED) ? 'none' : 'collabora';
    }
    if (explicit === 'onlyoffice') {
      return isExplicitTrue(env.ONLYOFFICE_ENABLED) ? 'onlyoffice' : 'none';
    }
    return 'none';
  }
  if (isExplicitTrue(env.ONLYOFFICE_ENABLED)) {
    return 'onlyoffice';
  }
  if (isExplicitTrue(env.COLLABORA_ENABLED)) {
    return 'collabora';
  }
  return 'none';
}

export function isAnyOfficeEngineEnabled(env: OfficeEngineEnvLike): boolean {
  return resolveOfficeEngine(env) !== 'none';
}

export function defaultCollaboraPublicUrl(serverUrl?: string | null): string {
  const base = (serverUrl?.trim() || 'http://localhost:19138').replace(/\/+$/, '');
  return `${base}${OFFICE_ENGINE_DEFAULTS.COLLABORA_PUBLIC_PATH}`;
}

export function resolveCollaboraExternalCspOrigin(env: {
  OFFICE_ENGINE?: string | null;
  ONLYOFFICE_ENABLED?: string | null;
  COLLABORA_ENABLED?: string | null;
  SERVER_URL?: string | null;
  COLLABORA_PUBLIC_URL?: string | null;
}): string | null {
  if (resolveOfficeEngine(env) !== 'collabora') return null;
  const serverBase = (env.SERVER_URL?.trim() || 'http://localhost:19138').replace(/\/+$/, '');
  const publicUrl = (env.COLLABORA_PUBLIC_URL?.trim() || defaultCollaboraPublicUrl(serverBase)).replace(/\/+$/, '');
  try {
    const serverOrigin = new URL(serverBase).origin;
    const collabUrl = new URL(publicUrl);
    if (collabUrl.protocol !== 'http:' && collabUrl.protocol !== 'https:') return null;
    return collabUrl.origin !== serverOrigin ? collabUrl.origin : null;
  } catch {
    return null;
  }
}

export function isCollaboraUiReadyMessage(data: unknown): boolean {
  let msg = data;
  if (typeof msg === 'string') {
    try {
      msg = JSON.parse(msg);
    } catch {
      return false;
    }
  }
  if (!msg || typeof msg !== 'object') return false;
  const id = (msg as { MessageId?: unknown }).MessageId;
  return id === 'App_LoadingStatus' || id === 'Doc_ModifiedStatus' || id === 'UI_Close' || id === 'Views_List' || id === 'Document_Loaded';
}
