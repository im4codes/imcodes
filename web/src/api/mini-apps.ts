/**
 * Pod-sticky REST API client for Mini-Apps Runtime (`/api/mini-apps?serverId=...`).
 * Mirrors `web/src/api/local-preview-bookmarks.ts` and reuses auth helpers from `../api.js`.
 */
import { COOKIE_CSRF, HEADER_CSRF } from '@shared/cookie-names.js';
import {
  MINI_APP_ERROR_CODE,
  MINI_APPS_API_PATH,
  MINI_APPS_LIMITS,
  sanitizeMiniAppDownloadFilename,
  type MiniAppLogsResponse,
  type MiniAppRecord,
  type MiniAppRuntimeStatus,
  type MiniAppSchemaResponse,
} from '@shared/mini-apps.js';
import { ApiError, apiFetch, getApiBaseUrl, getApiKey } from '../api.js';

export type MiniAppUiErrorCode =
  | 'daemon_offline'
  | 'unsupported'
  | 'timeout'
  | 'backup_too_large'
  | 'forbidden'
  | 'controlled_node_denied'
  | 'app_not_found'
  | typeof MINI_APP_ERROR_CODE.INVALID_REQUEST
  | 'action_failed';

export function miniAppRecordKey(serverId: string, appId: string): string {
  return `${serverId}\0${appId}`;
}

export function miniAppPortKey(serverId: string, port: number): string {
  return `${serverId}\0:${port}`;
}

function readCsrfCookie(): string | null {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') return null;
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE_CSRF}=([^;]+)`));
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function buildMiniAppsUrl(
  subPath: string,
  serverId: string,
  extraQuery?: Record<string, string | number | boolean | undefined>,
): string {
  const params = new URLSearchParams({ serverId });
  if (extraQuery) {
    for (const [k, v] of Object.entries(extraQuery)) {
      if (v !== undefined) params.set(k, String(v));
    }
  }
  return `${MINI_APPS_API_PATH}${subPath}?${params.toString()}`;
}

export function mapMiniAppErrorCode(err: unknown): MiniAppUiErrorCode {
  let status = 0;
  let text = '';
  if (err instanceof ApiError) {
    status = err.status;
    text = typeof err.body === 'string' ? err.body : '';
  } else if (err && typeof err === 'object') {
    const rec = err as { status?: unknown; error?: unknown; body?: unknown; message?: unknown };
    if (typeof rec.status === 'number') status = rec.status;
    if (typeof rec.error === 'string') text = rec.error;
    else if (typeof rec.body === 'string') text = rec.body;
    else if (typeof rec.message === 'string') text = rec.message;
  } else if (typeof err === 'string') {
    text = err;
  }
  const lower = text.toLowerCase();
  if (status === 413 || lower.includes('backup_too_large')) return 'backup_too_large';
  if (lower.includes('controlled_node_denied')) return 'controlled_node_denied';
  if (status === 501 || lower.includes('unsupported')) return 'unsupported';
  if (status === 503 || lower.includes('daemon_offline')) return 'daemon_offline';
  if (status === 504 || lower.includes('timeout')) return 'timeout';
  if (status === 404 || lower.includes('app_not_found')) return 'app_not_found';
  if (status === 403 || status === 401 || lower.includes('forbidden')) return 'forbidden';
  if (status === 400 || lower.includes(MINI_APP_ERROR_CODE.INVALID_APP_ID) || lower.includes(MINI_APP_ERROR_CODE.INVALID_REQUEST)) {
    return MINI_APP_ERROR_CODE.INVALID_REQUEST;
  }
  return 'action_failed';
}

interface ApiDataEnvelope<T> {
  ok: boolean;
  data: T;
  error?: string;
  message?: string;
}

export async function listMiniApps(
  serverId: string,
  signal?: AbortSignal,
): Promise<MiniAppRecord[]> {
  const res = await apiFetch<ApiDataEnvelope<MiniAppRecord[]>>(
    buildMiniAppsUrl('', serverId),
    signal ? { signal } : undefined,
  );
  return Array.isArray(res?.data) ? res.data : [];
}

export async function getMiniApp(
  serverId: string,
  appId: string,
  signal?: AbortSignal,
): Promise<MiniAppRecord> {
  const res = await apiFetch<ApiDataEnvelope<MiniAppRecord>>(
    buildMiniAppsUrl(`/${encodeURIComponent(appId)}`, serverId),
    signal ? { signal } : undefined,
  );
  return res.data;
}

export async function startMiniApp(
  serverId: string,
  appId: string,
): Promise<MiniAppRuntimeStatus> {
  const res = await apiFetch<ApiDataEnvelope<MiniAppRuntimeStatus>>(
    buildMiniAppsUrl(`/${encodeURIComponent(appId)}/start`, serverId),
    { method: 'POST' },
  );
  return res.data;
}

export async function stopMiniApp(
  serverId: string,
  appId: string,
): Promise<MiniAppRuntimeStatus> {
  const res = await apiFetch<ApiDataEnvelope<MiniAppRuntimeStatus>>(
    buildMiniAppsUrl(`/${encodeURIComponent(appId)}/stop`, serverId),
    { method: 'POST' },
  );
  return res.data;
}

export async function restartMiniApp(
  serverId: string,
  appId: string,
): Promise<MiniAppRuntimeStatus> {
  const res = await apiFetch<ApiDataEnvelope<MiniAppRuntimeStatus>>(
    buildMiniAppsUrl(`/${encodeURIComponent(appId)}/restart`, serverId),
    { method: 'POST' },
  );
  return res.data;
}

export async function fetchMiniAppLogs(
  serverId: string,
  appId: string,
  lines: number = MINI_APPS_LIMITS.LOG_DEFAULT_TAIL_LINES,
  signal?: AbortSignal,
): Promise<MiniAppLogsResponse> {
  const clamped = Math.max(1, Math.min(MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES, Math.trunc(lines)));
  const res = await apiFetch<ApiDataEnvelope<MiniAppLogsResponse>>(
    buildMiniAppsUrl(`/${encodeURIComponent(appId)}/logs`, serverId, { lines: clamped }),
    signal ? { signal } : undefined,
  );
  return res.data;
}

export async function fetchMiniAppSchemaApi(
  serverId: string,
  appId: string,
  signal?: AbortSignal,
): Promise<MiniAppSchemaResponse> {
  const res = await apiFetch<ApiDataEnvelope<MiniAppSchemaResponse>>(
    buildMiniAppsUrl(`/${encodeURIComponent(appId)}/schema`, serverId),
    signal ? { signal } : undefined,
  );
  return res.data;
}

export async function uninstallMiniApp(
  serverId: string,
  appId: string,
  keepBookmark: boolean,
): Promise<{ appId: string; keepBookmark: boolean }> {
  const res = await apiFetch<ApiDataEnvelope<{ appId: string; keepBookmark: boolean }>>(
    buildMiniAppsUrl(`/${encodeURIComponent(appId)}`, serverId, { keepBookmark: keepBookmark ? 1 : 0 }),
    { method: 'DELETE' },
  );
  return res.data;
}

function parseContentDispositionFilename(header: string | null, fallbackAppId: string): string {
  if (header) {
    const match = header.match(/filename="([^"]+)"/i) ?? header.match(/filename=([^;\s]+)/i);
    const candidate = match?.[1]?.trim();
    if (candidate && /^[a-z0-9._-]+$/i.test(candidate) && candidate.endsWith('.tar.gz')) {
      return candidate;
    }
  }
  return sanitizeMiniAppDownloadFilename(fallbackAppId);
}

export interface MiniAppBackupDownloadResult {
  blob: Blob;
  filename: string;
  sizeBytes: number;
}

export async function downloadMiniAppBackup(
  serverId: string,
  appId: string,
  signal?: AbortSignal,
): Promise<MiniAppBackupDownloadResult> {
  const relPath = buildMiniAppsUrl(`/${encodeURIComponent(appId)}/backup`, serverId);
  const baseUrl = getApiBaseUrl();
  const fullUrl = baseUrl ? `${baseUrl.replace(/\/+$/, '')}${relPath}` : relPath;
  const headers = new Headers();
  const apiKey = getApiKey();
  if (apiKey) {
    headers.set('Authorization', `Bearer ${apiKey}`);
  } else {
    const csrf = readCsrfCookie();
    if (csrf) headers.set(HEADER_CSRF, csrf);
  }
  const response = await fetch(fullUrl, {
    method: 'POST',
    headers,
    credentials: apiKey ? 'omit' : 'include',
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new ApiError(response.status, bodyText || `HTTP ${response.status}`);
  }
  const blob = await response.blob();
  const filename = parseContentDispositionFilename(response.headers.get('Content-Disposition'), appId);
  return {
    blob,
    filename,
    sizeBytes: blob.size,
  };
}
