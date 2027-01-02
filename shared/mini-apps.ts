/**
 * Canonical shared contract for IM.codes local Mini-Apps Runtime.
 * Shared across daemon, server, and web without duplicating constants or rules.
 */

export const MINI_APPS_PORT_RANGE = {
  MIN: 18400,
  MAX: 18999,
  COUNT: 600,
} as const;

export const MINI_APPS_LOOPBACK_HOST = '127.0.0.1' as const;
export const MINI_APPS_MANIFEST_VERSION = 1 as const;
export const MINI_APPS_API_PATH = '/api/mini-apps' as const;
export const MINI_APPS_DEPLOY_SUBPATH = '/deploy' as const;
export const MINI_APPS_HOOK_PATH = '/mini-apps/rpc' as const;
export const MINI_APPS_HOOK_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const MINI_APPS_MCP_TOOL = 'mini_apps_manage' as const;
export const MINI_APPS_MCP_GROUP = 'mini-apps' as const;
export const MINI_APP_AI_INTEGRATION_PHRASE =
  'default AI: loopback HTTP/JSON + /api/schema for IM.codes AI, no in-app AI chat/LLM client' as const;
export const MINI_APP_AI_INTEGRATION_HINT =
  'AI-ready by default: expose loopback HTTP/JSON APIs plus GET /api/schema so IM.codes AI can read/write/control this app from chat. Do NOT embed an AI chat input or direct LLM API client in the app UI.' as const;

export const MINI_APPS_MCP_ACTIONS = [
  'list',
  'get',
  'create',
  'start',
  'stop',
  'restart',
  'logs',
  'health',
  'schema',
  'backup',
  'uninstall',
  'deploy_remote',
] as const;
export type MiniAppMcpAction = (typeof MINI_APPS_MCP_ACTIONS)[number];

export const MINI_APPS_STATES = [
  'stopped',
  'starting',
  'healthy',
  'unhealthy',
  'crash_loop_backoff',
] as const;
export type MiniAppState = (typeof MINI_APPS_STATES)[number];

export const MINI_APP_ERROR_CODE = {
  INVALID_APP_ID: 'invalid_app_id',
  INVALID_MANIFEST: 'invalid_manifest',
  INVALID_PATH: 'invalid_path',
  SYMLINK_ESCAPE: 'symlink_escape',
  APP_EXISTS: 'app_exists',
  APP_NOT_FOUND: 'app_not_found',
  PORT_EXHAUSTED: 'port_exhausted',
  PORT_CONFLICT: 'port_conflict',
  STARTUP_TIMEOUT: 'startup_timeout',
  PROCESS_EXITED: 'process_exited',
  BACKUP_FAILED: 'backup_failed',
  BACKUP_TOO_LARGE: 'backup_too_large',
  DEPLOY_FAILED: 'deploy_failed',
  DEPLOY_TOO_LARGE: 'deploy_too_large',
  INVALID_ARCHIVE: 'invalid_archive',
  DAEMON_OFFLINE: 'daemon_offline',
  UNSUPPORTED: 'unsupported',
  FORBIDDEN: 'forbidden',
  CONTROLLED_NODE_DENIED: 'controlled_node_denied',
  TIMEOUT: 'timeout',
  INVALID_REQUEST: 'invalid_request',
  INVALID_ENV_KEY: 'invalid_env_key',
  INTERNAL_ERROR: 'internal_error',
} as const;

export const MINI_APPS_ERROR_CODES = [
  MINI_APP_ERROR_CODE.INVALID_APP_ID,
  MINI_APP_ERROR_CODE.INVALID_MANIFEST,
  MINI_APP_ERROR_CODE.INVALID_PATH,
  MINI_APP_ERROR_CODE.SYMLINK_ESCAPE,
  MINI_APP_ERROR_CODE.APP_EXISTS,
  MINI_APP_ERROR_CODE.APP_NOT_FOUND,
  MINI_APP_ERROR_CODE.PORT_EXHAUSTED,
  MINI_APP_ERROR_CODE.PORT_CONFLICT,
  MINI_APP_ERROR_CODE.STARTUP_TIMEOUT,
  MINI_APP_ERROR_CODE.PROCESS_EXITED,
  MINI_APP_ERROR_CODE.BACKUP_FAILED,
  MINI_APP_ERROR_CODE.BACKUP_TOO_LARGE,
  MINI_APP_ERROR_CODE.DEPLOY_FAILED,
  MINI_APP_ERROR_CODE.DEPLOY_TOO_LARGE,
  MINI_APP_ERROR_CODE.INVALID_ARCHIVE,
  MINI_APP_ERROR_CODE.DAEMON_OFFLINE,
  MINI_APP_ERROR_CODE.UNSUPPORTED,
  MINI_APP_ERROR_CODE.FORBIDDEN,
  MINI_APP_ERROR_CODE.CONTROLLED_NODE_DENIED,
  MINI_APP_ERROR_CODE.TIMEOUT,
  MINI_APP_ERROR_CODE.INVALID_REQUEST,
  MINI_APP_ERROR_CODE.INVALID_ENV_KEY,
  MINI_APP_ERROR_CODE.INTERNAL_ERROR,
] as const;
export type MiniAppErrorCode = (typeof MINI_APPS_ERROR_CODES)[number];

export const MINI_APPS_WS_MESSAGE_TYPES = {
  LIST: 'mini_apps.list',
  GET: 'mini_apps.get',
  CREATE: 'mini_apps.create',
  UPDATE: 'mini_apps.update',
  START: 'mini_apps.start',
  STOP: 'mini_apps.stop',
  RESTART: 'mini_apps.restart',
  LOGS: 'mini_apps.logs',
  SCHEMA: 'mini_apps.schema',
  BACKUP: 'mini_apps.backup',
  UNINSTALL: 'mini_apps.uninstall',
  DEPLOY: 'mini_apps.deploy',
  RPC_REQUEST: 'mini_apps.rpc_request',
  RPC_RESULT: 'mini_apps.rpc_result',
  EVENT_STATE: 'mini_apps.state',
  EVENT_PORT_CHANGED: 'mini_apps.port_changed',
} as const;

export const MINI_APPS_WS_RPC_ACTIONS = [
  MINI_APPS_WS_MESSAGE_TYPES.LIST,
  MINI_APPS_WS_MESSAGE_TYPES.GET,
  MINI_APPS_WS_MESSAGE_TYPES.START,
  MINI_APPS_WS_MESSAGE_TYPES.STOP,
  MINI_APPS_WS_MESSAGE_TYPES.RESTART,
  MINI_APPS_WS_MESSAGE_TYPES.LOGS,
  MINI_APPS_WS_MESSAGE_TYPES.SCHEMA,
  MINI_APPS_WS_MESSAGE_TYPES.BACKUP,
  MINI_APPS_WS_MESSAGE_TYPES.UNINSTALL,
  MINI_APPS_WS_MESSAGE_TYPES.DEPLOY,
] as const;
export type MiniAppWsRpcAction = (typeof MINI_APPS_WS_RPC_ACTIONS)[number];

export const MINI_APPS_LIMITS = {
  APP_ID_MIN_LEN: 2,
  APP_ID_MAX_LEN: 48,
  NAME_MAX_LEN: 80,
  DESCRIPTION_MAX_LEN: 280,
  VERSION_MAX_LEN: 32,
  HTTP_PATH_MAX_LEN: 128,
  MAX_STATIC_ENV_ENTRIES: 32,
  MAX_ENV_KEY_LEN: 64,
  MAX_ENV_VALUE_LEN: 1024,
  LOG_MAX_FILE_BYTES: 2 * 1024 * 1024,
  LOG_MAX_FILES: 3,
  LOG_DEFAULT_TAIL_LINES: 100,
  LOG_MAX_TAIL_LINES: 500,
  LOG_TAIL_MAX_BYTES: 256 * 1024,
  LIST_DESCRIPTION_MAX_LEN: 120,
  CRASH_LOG_TAIL_LINES: 50,
  HEALTH_PROBE_TIMEOUT_MS: 2_000,
  HEALTH_PROBE_MAX_BYTES: 64 * 1024,
  HEALTH_POLL_INTERVAL_MS: 250,
  HEALTH_LIVE_PROBE_DEDUPE_MS: 2_500,
  STARTUP_TIMEOUT_MS: 15_000,
  STOP_GRACE_MS: 3_000,
  RESTART_BACKOFF_STEPS_MS: [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const,
  MAX_RESTARTS_IN_WINDOW: 5,
  RESTART_WINDOW_MS: 300_000,
  HEALTHY_RESET_MS: 60_000,
  SSE_KEEPALIVE_INTERVAL_MS: 25_000,
  BACKUP_MAX_ARCHIVE_BYTES: 256 * 1024 * 1024,
  // Base64 JSON expands raw archives by ~4/3x; 4 MiB keeps replies cleanly inside the 8 MiB CoreLaneSocket budget.
  BACKUP_DOWNLOAD_MAX_BYTES: 4 * 1024 * 1024,
  WS_RESPONSE_MAX_BYTES: 6 * 1024 * 1024,
  BACKUP_MAX_FILES: 10_000,
  BACKUP_MAX_SINGLE_FILE_BYTES: 128 * 1024 * 1024,
  // Deploy archive matches download limit so base64 JSON fits safely inside the 8 MiB CoreLaneSocket budget.
  DEPLOY_MAX_ARCHIVE_BYTES: 4 * 1024 * 1024,
  DEPLOY_MAX_UNCOMPRESSED_BYTES: 64 * 1024 * 1024,
  DEPLOY_MAX_FILES: 1_000,
  DEPLOY_MAX_SINGLE_FILE_BYTES: 16 * 1024 * 1024,
  DEPLOY_RPC_TIMEOUT_MS: 90_000,
  RPC_TIMEOUT_MS: 30_000,
  BACKUP_RPC_TIMEOUT_MS: 60_000,
  DEFAULT_ENTRY: 'server.mjs',
  DEFAULT_APP_VERSION: '1.0.0',
  DEFAULT_HEALTH_PATH: '/api/health',
  DEFAULT_SCHEMA_PATH: '/api/schema',
} as const;

export const MINI_APPS_RESERVED_ENV_KEYS: ReadonlySet<string> = new Set([
  'HOST',
  'PORT',
  'IMCODES_APP_ID',
  'IMCODES_APP_DIR',
  'IMCODES_APP_DATA_DIR',
  'IMCODES_HOME',
]);

export const MINI_APPS_FILES = {
  MANIFEST: 'app.json',
  REGISTRY: 'registry.json',
  DATA_DIR: 'data',
  LOGS_DIR: 'logs',
  LOG_FILE: 'app.log',
  BACKUPS_DIR: '.backups',
} as const;

const APP_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_ENV_KEY_RE = /(_token|_key|_secret|password|credential|^jwt_|^aws_|^imcodes_daemon)/i;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
// Strict printable ASCII HTTP path characters (plus valid %XX percent-encoding).
// Rejects spaces, whitespace, non-ASCII, query/fragment, and unescaped characters.
const SAFE_HTTP_PATH_RE = /^\/(?:[A-Za-z0-9\-._~:@!$&'()*+,;=/]|%[0-9A-Fa-f]{2})*$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface MiniAppBookmarkConfig {
  enabled?: boolean;
  pinned?: boolean;
  path?: string;
}

export interface MiniAppManifest {
  manifestVersion: typeof MINI_APPS_MANIFEST_VERSION;
  id: string;
  name: string;
  version: string;
  description: string;
  entry: string;
  port?: number;
  healthPath: string;
  schemaPath: string;
  autoStart: boolean;
  env: Record<string, string>;
  bookmark?: MiniAppBookmarkConfig;
  bookmarkId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface MiniAppRegistryEntry {
  id: string;
  name: string;
  port: number;
  entry: string;
  autoStart: boolean;
  updatedAt: number;
}

export interface MiniAppRegistry {
  version: typeof MINI_APPS_MANIFEST_VERSION;
  apps: Record<string, MiniAppRegistryEntry>;
}

export interface MiniAppRuntimeStatus {
  id: string;
  state: MiniAppState;
  pid: number | null;
  port: number | null;
  url: string | null;
  startedAt: number | null;
  lastHealthyAt: number | null;
  lastExitCode: number | null;
  lastExitSignal: string | null;
  lastError: string | null;
  restartCountInWindow: number;
  nextRetryAt: number | null;
  crashLogTail: string[];
  storage?: string | null;
}

export interface MiniAppPortChangeEvent {
  appId: string;
  previousPort: number;
  port: number;
  timestamp: number;
}

export interface MiniAppHealthResult {
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  body: unknown;
  error?: string;
}

export interface MiniAppBackupResult {
  appId: string;
  archivePath: string;
  sizeBytes: number;
  fileCount: number;
  sqliteSnapshots: string[];
  skippedSymlinks: number;
  createdAt: number;
}

export interface MiniAppRecord {
  manifest: MiniAppManifest;
  runtime: MiniAppRuntimeStatus;
}

export class MiniAppError extends Error {
  readonly code: MiniAppErrorCode;
  constructor(code: MiniAppErrorCode, message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'MiniAppError';
    this.code = code;
    if (options && 'cause' in options && options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
  }
}

export function isValidMiniAppId(id: unknown): id is string {
  return typeof id === 'string' && APP_ID_RE.test(id);
}

export function isValidMiniAppPort(port: unknown): port is number {
  return (
    typeof port === 'number'
    && Number.isInteger(port)
    && port >= MINI_APPS_PORT_RANGE.MIN
    && port <= MINI_APPS_PORT_RANGE.MAX
  );
}

export function isSecretMiniAppEnvKey(key: string): boolean {
  return SECRET_ENV_KEY_RE.test(key);
}

export function validateMiniAppRelativeEntryPath(
  input: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof input !== 'string') {
    return { ok: false, error: 'Entry path must be a string' };
  }
  if (!input || input.trim() !== input) {
    return { ok: false, error: 'Entry path must be non-empty without surrounding whitespace' };
  }
  if (CONTROL_CHAR_RE.test(input)) {
    return { ok: false, error: 'Entry path must not contain control characters' };
  }
  if (WINDOWS_DRIVE_RE.test(input)) {
    return { ok: false, error: 'Entry path must not include a Windows drive prefix' };
  }
  if (input.startsWith('/') || input.startsWith('\\') || input.includes('\\')) {
    return { ok: false, error: 'Entry path must be a POSIX relative path' };
  }
  const segments = input.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return { ok: false, error: 'Entry path must not contain empty, ".", or ".." segments' };
    }
  }
  return { ok: true, value: segments.join('/') };
}

export function validateMiniAppHttpPath(
  input: unknown,
  fallback: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (input === undefined || input === null || input === '') {
    return { ok: true, value: fallback };
  }
  if (typeof input !== 'string') {
    return { ok: false, error: 'HTTP path must be a string' };
  }
  if (
    input.length > MINI_APPS_LIMITS.HTTP_PATH_MAX_LEN
    || CONTROL_CHAR_RE.test(input)
    || !SAFE_HTTP_PATH_RE.test(input)
    || input.startsWith('//')
    || input.includes('//')
    || input.includes('\\')
    || input.includes('..')
  ) {
    return { ok: false, error: `Invalid HTTP path: ${input}` };
  }
  return { ok: true, value: input };
}

export function sanitizeMiniAppStaticEnv(
  raw: unknown,
): { env: Record<string, string>; strippedKeys: string[] } {
  const env: Record<string, string> = {};
  const strippedKeys: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { env, strippedKeys };
  }
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      !key
      || key.length > MINI_APPS_LIMITS.MAX_ENV_KEY_LEN
      || !ENV_KEY_RE.test(key)
      || MINI_APPS_RESERVED_ENV_KEYS.has(key.toUpperCase())
      || isSecretMiniAppEnvKey(key)
    ) {
      strippedKeys.push(key);
      continue;
    }
    if (typeof value !== 'string' || CONTROL_CHAR_RE.test(value)) {
      strippedKeys.push(key);
      continue;
    }
    if (count >= MINI_APPS_LIMITS.MAX_STATIC_ENV_ENTRIES) {
      strippedKeys.push(key);
      continue;
    }
    env[key] = value.slice(0, MINI_APPS_LIMITS.MAX_ENV_VALUE_LEN);
    count += 1;
  }
  return { env, strippedKeys };
}

export function normalizeMiniAppManifest(
  raw: unknown,
  now: number = Date.now(),
): { ok: true; value: MiniAppManifest } | { ok: false; code: MiniAppErrorCode; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'invalid_manifest', error: 'Manifest must be a JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.manifestVersion !== undefined && obj.manifestVersion !== MINI_APPS_MANIFEST_VERSION) {
    return {
      ok: false,
      code: 'invalid_manifest',
      error: `Unsupported manifestVersion: ${String(obj.manifestVersion)}`,
    };
  }
  if (!isValidMiniAppId(obj.id)) {
    return {
      ok: false,
      code: 'invalid_app_id',
      error: 'App id must match ^[a-z0-9][a-z0-9-]{1,47}$',
    };
  }
  const rawName = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!rawName || rawName.length > MINI_APPS_LIMITS.NAME_MAX_LEN || CONTROL_CHAR_RE.test(rawName)) {
    return { ok: false, code: 'invalid_manifest', error: 'Manifest name is required (1-80 printable chars)' };
  }
  const rawVersion = typeof obj.version === 'string' && obj.version.trim()
    ? obj.version.trim()
    : MINI_APPS_LIMITS.DEFAULT_APP_VERSION;
  if (rawVersion.length > MINI_APPS_LIMITS.VERSION_MAX_LEN || CONTROL_CHAR_RE.test(rawVersion)) {
    return { ok: false, code: 'invalid_manifest', error: 'Manifest version is invalid' };
  }
  const rawDescription = typeof obj.description === 'string' ? obj.description.trim() : '';
  if (rawDescription.length > MINI_APPS_LIMITS.DESCRIPTION_MAX_LEN) {
    return { ok: false, code: 'invalid_manifest', error: 'Manifest description exceeds maximum length' };
  }
  const entryCheck = validateMiniAppRelativeEntryPath(obj.entry ?? MINI_APPS_LIMITS.DEFAULT_ENTRY);
  if (!entryCheck.ok) {
    return { ok: false, code: 'invalid_path', error: entryCheck.error };
  }
  let port: number | undefined;
  if (obj.port !== undefined && obj.port !== null) {
    if (!isValidMiniAppPort(obj.port)) {
      return {
        ok: false,
        code: 'invalid_manifest',
        error: `Port must be an integer within ${MINI_APPS_PORT_RANGE.MIN}-${MINI_APPS_PORT_RANGE.MAX}`,
      };
    }
    port = obj.port;
  }
  const healthCheck = validateMiniAppHttpPath(obj.healthPath, MINI_APPS_LIMITS.DEFAULT_HEALTH_PATH);
  if (!healthCheck.ok) {
    return { ok: false, code: 'invalid_manifest', error: healthCheck.error };
  }
  const schemaCheck = validateMiniAppHttpPath(obj.schemaPath, MINI_APPS_LIMITS.DEFAULT_SCHEMA_PATH);
  if (!schemaCheck.ok) {
    return { ok: false, code: 'invalid_manifest', error: schemaCheck.error };
  }
  const autoStart = typeof obj.autoStart === 'boolean' ? obj.autoStart : false;
  const { env } = sanitizeMiniAppStaticEnv(obj.env);
  let bookmark: MiniAppBookmarkConfig | undefined;
  if (obj.bookmark !== undefined && obj.bookmark !== null) {
    if (typeof obj.bookmark !== 'object' || Array.isArray(obj.bookmark)) {
      return { ok: false, code: 'invalid_manifest', error: 'Manifest bookmark config must be an object' };
    }
    const rawBm = obj.bookmark as Record<string, unknown>;
    const bmPathCheck = validateMiniAppHttpPath(rawBm.path, '/');
    if (!bmPathCheck.ok) {
      return { ok: false, code: 'invalid_manifest', error: bmPathCheck.error };
    }
    bookmark = {
      ...(typeof rawBm.enabled === 'boolean' ? { enabled: rawBm.enabled } : {}),
      ...(typeof rawBm.pinned === 'boolean' ? { pinned: rawBm.pinned } : {}),
      ...(rawBm.path !== undefined ? { path: bmPathCheck.value } : {}),
    };
  }
  let bookmarkId: string | undefined;
  if (typeof obj.bookmarkId === 'string') {
    const cleanBookmarkId = obj.bookmarkId.trim();
    if (cleanBookmarkId && cleanBookmarkId.length <= 64 && !CONTROL_CHAR_RE.test(cleanBookmarkId)) {
      bookmarkId = cleanBookmarkId;
    }
  }
  const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
    ? Math.trunc(obj.createdAt)
    : now;
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
    ? Math.trunc(obj.updatedAt)
    : createdAt;

  return {
    ok: true,
    value: {
      manifestVersion: MINI_APPS_MANIFEST_VERSION,
      id: obj.id,
      name: rawName,
      version: rawVersion,
      description: rawDescription,
      entry: entryCheck.value,
      ...(port !== undefined ? { port } : {}),
      healthPath: healthCheck.value,
      schemaPath: schemaCheck.value,
      autoStart,
      env,
      ...(bookmark ? { bookmark } : {}),
      ...(bookmarkId ? { bookmarkId } : {}),
      createdAt,
      updatedAt,
    },
  };
}

export function isSafeLoopbackOrigin(origin: string | undefined | null): boolean {
  if (typeof origin !== 'string' || !origin || origin === '*' || origin === 'null') {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.origin !== origin) return false;
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

export function buildMiniAppLoopbackUrl(port: number): string {
  return `http://${MINI_APPS_LOOPBACK_HOST}:${port}`;
}

export interface MiniAppLogsResponse {
  appId: string;
  lines: string[];
  truncated: boolean;
  totalLines: number;
}

export interface MiniAppSchemaResponse {
  appId: string;
  available: boolean;
  reason?: string;
  statusCode?: number | null;
  schema: unknown;
}

export interface MiniAppBackupRpcPayload extends MiniAppBackupResult {
  filename: string;
  dataBase64: string;
}

export interface MiniAppDeployResult {
  appId: string;
  manifest: MiniAppManifest;
  runtime: MiniAppRuntimeStatus;
  upgraded: boolean;
  preservedData: boolean;
  fileCount: number;
  bookmarkId?: string | null;
  bookmarkSynced?: boolean;
  bookmarkSyncError?: string;
  deployedAt: number;
}

export interface MiniAppWsRpcOutcome<T = unknown> {
  ok: boolean;
  data?: T;
  error?: MiniAppErrorCode;
  message?: string;
}

export function isMiniAppWsRpcAction(value: unknown): value is MiniAppWsRpcAction {
  return typeof value === 'string' && (MINI_APPS_WS_RPC_ACTIONS as readonly string[]).includes(value);
}

/**
 * Build a strictly header-safe ASCII `.tar.gz` filename for `Content-Disposition`
 * downloads (preventing CRLF/quote/path injection across browsers and WebViews).
 */
export function sanitizeMiniAppDownloadFilename(appId: string, timestamp: number = Date.now()): string {
  const safeId = appId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MINI_APPS_LIMITS.APP_ID_MAX_LEN) || 'mini-app';
  const safeTs = Number.isFinite(timestamp) && timestamp > 0
    ? Math.trunc(timestamp)
    : Date.now();
  return `${safeId}-backup-${safeTs}.tar.gz`;
}
