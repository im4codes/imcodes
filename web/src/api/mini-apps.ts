/**
 * Pod-sticky REST API client for Mini-Apps Runtime (`/api/mini-apps?serverId=...`).
 * Mirrors `web/src/api/local-preview-bookmarks.ts` and reuses auth helpers from `../api.js`.
 */
import { COOKIE_CSRF, HEADER_CSRF } from '@shared/cookie-names.js';
import {
  MINI_APP_ERROR_CODE,
  MINI_APPS_API_PATH,
  MINI_APPS_DEPLOY_SUBPATH,
  MINI_APPS_LIMITS,
  sanitizeMiniAppDownloadFilename,
  type MiniAppDeployResult,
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
  | 'deploy_too_large'
  | 'invalid_archive'
  | 'deploy_failed'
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
  if (lower.includes('deploy_too_large')) return 'deploy_too_large';
  if (status === 413 || lower.includes('backup_too_large')) return 'backup_too_large';
  if (lower.includes('invalid_archive')) return 'invalid_archive';
  if (lower.includes('deploy_failed')) return 'deploy_failed';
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
  options?: { ephemeral?: boolean },
): Promise<MiniAppBackupDownloadResult> {
  const relPath = buildMiniAppsUrl(
    `/${encodeURIComponent(appId)}/backup`,
    serverId,
    options?.ephemeral ? { ephemeral: 1 } : undefined,
  );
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

export interface MiniAppRemoteDeployOptions {
  preserveData?: boolean;
  autoStart?: boolean;
  pinned?: boolean;
  startImmediately?: boolean;
  signal?: AbortSignal;
}

async function blobToBase64(blob: Blob): Promise<string> {
  let arrayBuf: ArrayBuffer;
  if (typeof blob.arrayBuffer === 'function') {
    arrayBuf = await blob.arrayBuffer();
  } else {
    arrayBuf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error('Failed to read backup blob'));
      reader.readAsArrayBuffer(blob);
    });
  }
  const bytes = new Uint8Array(arrayBuf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function deployMiniAppFromArchiveApi(
  targetServerId: string,
  body: {
    appId?: string;
    archiveBase64: string;
    preserveData?: boolean;
    autoStart?: boolean;
    pinned?: boolean;
    startImmediately?: boolean;
  },
  signal?: AbortSignal,
): Promise<MiniAppDeployResult> {
  const res = await apiFetch<ApiDataEnvelope<MiniAppDeployResult>>(
    buildMiniAppsUrl(MINI_APPS_DEPLOY_SUBPATH, targetServerId),
    {
      method: 'POST',
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    },
  );
  return res.data;
}

export async function deployMiniAppToTargetServer(
  sourceServerId: string,
  appId: string,
  targetServerId: string,
  options: MiniAppRemoteDeployOptions = {},
): Promise<MiniAppDeployResult> {
  const packed = await downloadMiniAppBackup(sourceServerId, appId, options.signal, { ephemeral: true });
  if (packed.sizeBytes > MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES) {
    throw new ApiError(413, 'deploy_too_large');
  }
  const archiveBase64 = await blobToBase64(packed.blob);
  return await deployMiniAppFromArchiveApi(
    targetServerId,
    {
      appId,
      archiveBase64,
      ...(options.preserveData !== undefined ? { preserveData: options.preserveData } : {}),
      ...(options.autoStart !== undefined ? { autoStart: options.autoStart } : {}),
      ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
      ...(options.startImmediately !== undefined ? { startImmediately: options.startImmediately } : {}),
    },
    options.signal,
  );
}
