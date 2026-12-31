import {
  ORG_UNIT_ERRORS,
  ORG_UNIT_IDENTITY_MAX_CHARS,
  ORG_UNIT_MAX_DEPTH,
  ORG_UNIT_MAX_UNITS_PER_USER,
  ORG_UNIT_NAME_MAX_CHARS,
} from '@shared/org-units.js';

export const ORG_UNIT_SPAWN_ERROR_CODES = {
  SERVER_OFFLINE: 'server_offline',
  SERVER_NO_CONNECTION: 'server_no_connection',
  PROJECT_REQUIRED: 'project_required',
  DIR_REQUIRED: 'dir_required',
  AGENT_REQUIRED: 'agent_required',
  TIMEOUT: 'timeout',
  START_FAILED: 'start_failed',
  PROJECT_NAME_CONFLICT: 'project_name_conflict',
  WS_SEND_FAILED: 'ws_send_failed',
} as const;

export type OrgUnitSpawnErrorCode =
  typeof ORG_UNIT_SPAWN_ERROR_CODES[keyof typeof ORG_UNIT_SPAWN_ERROR_CODES];

const KNOWN_ERROR_CODES = new Set<string>([
  ...Object.values(ORG_UNIT_ERRORS),
  ...Object.values(ORG_UNIT_SPAWN_ERROR_CODES),
]);

/**
 * Structured error thrown by the org-unit session spawner so callers map stable
 * error codes through i18n instead of displaying raw English messages.
 */
export class OrgUnitSpawnError extends Error {
  public readonly code: OrgUnitSpawnErrorCode;
  public readonly detail?: string;

  constructor(code: OrgUnitSpawnErrorCode, detail?: string) {
    super(code);
    this.name = 'OrgUnitSpawnError';
    this.code = code;
    this.detail = detail;
  }
}

function asApiErrorLike(err: unknown): {
  code?: unknown;
  errorCode?: unknown;
  status?: unknown;
} | null {
  if (!err || typeof err !== 'object' || err instanceof OrgUnitSpawnError) {
    return null;
  }
  // Avoid runtime value import of ApiError from ../api.js so modules remain
  // safe when tests partially mock ../api.js without re-exporting ApiError.
  if ((err as { name?: unknown }).name !== 'ApiError') {
    return null;
  }
  return err as { code?: unknown; errorCode?: unknown; status?: unknown };
}

export function extractOrgUnitErrorCode(err: unknown): string {
  if (err instanceof OrgUnitSpawnError) {
    return err.code;
  }
  const apiErr = asApiErrorLike(err);
  if (apiErr) {
    const rawCode = apiErr.code ?? apiErr.errorCode ?? '';
    const apiCode = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (KNOWN_ERROR_CODES.has(apiCode)) return apiCode;
    if (apiErr.status === 401 || apiErr.status === 403) return ORG_UNIT_ERRORS.FORBIDDEN;
    if (apiErr.status === 404) return ORG_UNIT_ERRORS.NOT_FOUND;
    return 'generic';
  }
  if (typeof err === 'string') {
    const trimmed = err.trim();
    if (KNOWN_ERROR_CODES.has(trimmed)) return trimmed;
    return 'generic';
  }
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && KNOWN_ERROR_CODES.has(code)) return code;
    if (KNOWN_ERROR_CODES.has(err.message.trim())) return err.message.trim();
  }
  return 'generic';
}

export function resolveOrgUnitErrorMessage(
  t: (key: string, params?: Record<string, unknown>) => string,
  err: unknown,
): string {
  const code = extractOrgUnitErrorCode(err);
  if (code === 'generic' || !KNOWN_ERROR_CODES.has(code)) {
    return t('orgUnits.errors.generic');
  }
  const params: Record<string, unknown> = {
    defaultValue: t('orgUnits.errors.generic'),
  };
  if (code === ORG_UNIT_ERRORS.IDENTITY_TOO_LARGE) {
    params.limit = ORG_UNIT_IDENTITY_MAX_CHARS;
  } else if (code === ORG_UNIT_ERRORS.MAX_DEPTH) {
    params.limit = ORG_UNIT_MAX_DEPTH;
  } else if (code === ORG_UNIT_ERRORS.MAX_COUNT) {
    params.limit = ORG_UNIT_MAX_UNITS_PER_USER;
  } else if (code === ORG_UNIT_ERRORS.NAME_TOO_LONG) {
    params.limit = ORG_UNIT_NAME_MAX_CHARS;
  }
  return t(`orgUnits.errors.${code}`, params);
}
