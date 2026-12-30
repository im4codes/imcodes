export const EXTERNAL_MCP_PROTOCOL_VERSION = 1;
export const EXTERNAL_MCP_MAX_SOURCES_PER_NODE = 4;
export const EXTERNAL_MCP_MAX_TOOLS_PER_SOURCE = 64;
export const EXTERNAL_MCP_MAX_TOOLS_PER_NODE = 128;
export const EXTERNAL_MCP_MAX_ALIASES_PER_GROUP = 12;
export const EXTERNAL_MCP_MAX_ALIAS_LENGTH = 64;
export const EXTERNAL_MCP_MAX_SUMMARY_LENGTH = 240;
export const EXTERNAL_MCP_MAX_DESCRIPTION_LENGTH = 1024;
export const EXTERNAL_MCP_MAX_ERROR_LENGTH = 512;

export const EXTERNAL_MCP_SOURCE_ID_PATTERN = /^[a-z0-9_-]{1,48}$/;
export const EXTERNAL_MCP_GROUP_ID_PATTERN = /^[a-z0-9_-]{1,48}$/;
export const EXTERNAL_MCP_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;
export const EXTERNAL_MCP_CORRELATION_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;

export const EXTERNAL_MCP_DEFAULT_TIMEOUT_MS = 30_000;
export const EXTERNAL_MCP_MIN_TIMEOUT_MS = 1_000;
export const EXTERNAL_MCP_MAX_TIMEOUT_MS = 120_000;

export const EXTERNAL_MCP_MAX_CATALOG_BYTES = 256 * 1024;
export const EXTERNAL_MCP_MAX_ARGUMENT_BYTES = 256 * 1024;
export const EXTERNAL_MCP_MAX_RESULT_BYTES = 4 * 1024 * 1024;

export const EXTERNAL_MCP_ACCESS_CLASS = {
  VIEW: 'view',
  EXECUTE: 'execute',
} as const;
export type ExternalMcpAccessClass =
  typeof EXTERNAL_MCP_ACCESS_CLASS[keyof typeof EXTERNAL_MCP_ACCESS_CLASS];

export interface ExternalMcpGroupMeta {
  id: string;
  summary: string;
  aliases?: string[];
}

export interface ExternalMcpToolEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  accessClass?: ExternalMcpAccessClass;
}

export type ExternalMcpValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/** Environment variable overriding the local External MCP discovery directory (empty string disables discovery). */
export const EXTERNAL_MCP_ENV_DIR_OVERRIDE = 'IMCODES_EXTERNAL_MCP_DIR';

/** Canonical Windows Named Pipe prefix (endpoint is always derived strictly from a validated `sourceId`). */
export const EXTERNAL_MCP_PIPE_PREFIX = '\\\\.\\pipe\\imcodes-ext-mcp-';

/** Canonical discovery directory suffix relative to `%LOCALAPPDATA%`, `$XDG_DATA_HOME`, or `$HOME/.local/share`. */
export const EXTERNAL_MCP_SUBDIR_PARTS = ['imcodes', 'external-mcp'] as const;

/** Subdirectory holding declarative standard MCP server registrations (`<dir>/registrations/<sourceId>.json`). */
export const EXTERNAL_MCP_REGISTRATIONS_SUBDIR = 'registrations';

export const EXTERNAL_MCP_MAX_SCAN_ENTRIES = 256;
export const EXTERNAL_MCP_MAX_DESCRIPTOR_BYTES = 8 * 1024;
export const EXTERNAL_MCP_MAX_REGISTRATION_BYTES = 32 * 1024;
export const EXTERNAL_MCP_MAX_REQUEST_BYTES = EXTERNAL_MCP_MAX_ARGUMENT_BYTES;
export const EXTERNAL_MCP_MAX_RESPONSE_BYTES = EXTERNAL_MCP_MAX_RESULT_BYTES;
export const EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES = 256;
export const EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES = 64;
export const EXTERNAL_MCP_MAX_CONCURRENT_INVOKES = 16;

export const EXTERNAL_MCP_LIST_TIMEOUT_MS = 5_000;
export const EXTERNAL_MCP_CONNECT_TIMEOUT_MS = 2_000;
export const EXTERNAL_MCP_REFRESH_INTERVAL_MS = 5_000;

export const EXTERNAL_MCP_LOCAL_METHOD = {
  TOOLS_LIST: 'tools/list',
  TOOLS_CALL: 'tools/call',
} as const;
export type ExternalMcpLocalMethod =
  typeof EXTERNAL_MCP_LOCAL_METHOD[keyof typeof EXTERNAL_MCP_LOCAL_METHOD];

export const EXTERNAL_MCP_TRANSPORT = {
  STDIO: 'stdio',
  HTTP: 'http',
} as const;
export type ExternalMcpTransportKind =
  typeof EXTERNAL_MCP_TRANSPORT[keyof typeof EXTERNAL_MCP_TRANSPORT];

export interface ExternalMcpDescriptor {
  version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
  sourceId: string;
  pid: number;
  groupId: string;
  groupSummary: string;
  groupAliases?: string[];
}

export interface ExternalMcpStdioTransportConfig {
  type: typeof EXTERNAL_MCP_TRANSPORT.STDIO;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface ExternalMcpHttpTransportConfig {
  type: typeof EXTERNAL_MCP_TRANSPORT.HTTP;
  url: string;
  headers?: Record<string, string>;
}

export type ExternalMcpTransportConfig =
  | ExternalMcpStdioTransportConfig
  | ExternalMcpHttpTransportConfig;

export interface ExternalMcpRegistration {
  version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
  sourceId: string;
  groupId: string;
  groupSummary: string;
  groupAliases?: string[];
  accessClass?: ExternalMcpAccessClass;
  timeoutMs?: number;
  transport: ExternalMcpTransportConfig;
}

export interface ExternalMcpRedactedRegistration {
  version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
  sourceId: string;
  groupId: string;
  groupSummary: string;
  groupAliases?: string[];
  accessClass: ExternalMcpAccessClass;
  timeoutMs: number;
  transport:
    | {
        type: typeof EXTERNAL_MCP_TRANSPORT.STDIO;
        command: string;
        args?: string[];
        env?: Record<string, string>;
        cwd?: string;
      }
    | {
        type: typeof EXTERNAL_MCP_TRANSPORT.HTTP;
        url: string;
        headers?: Record<string, string>;
      };
}

export type ExternalMcpLocalRpcRequest =
  | {
      version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
      id: string;
      method: typeof EXTERNAL_MCP_LOCAL_METHOD.TOOLS_LIST;
    }
  | {
      version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
      id: string;
      method: typeof EXTERNAL_MCP_LOCAL_METHOD.TOOLS_CALL;
      params: {
        toolName: string;
        arguments: Record<string, unknown>;
        timeoutMs?: number;
      };
    };

export type ExternalMcpLocalRpcResponse =
  | {
      version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
      id: string;
      ok: true;
      result: { group: ExternalMcpGroupMeta; tools: ExternalMcpToolEntry[] } | Record<string, unknown>;
    }
  | {
      version: typeof EXTERNAL_MCP_PROTOCOL_VERSION;
      id: string;
      ok: false;
      error: string;
    };

const utf8Encoder = new TextEncoder();
const ALLOWED_DESCRIPTOR_KEYS = new Set([
  'version',
  'sourceId',
  'pid',
  'groupId',
  'groupSummary',
  'groupAliases',
]);
const ALLOWED_REGISTRATION_KEYS = new Set([
  'version',
  'sourceId',
  'groupId',
  'groupSummary',
  'groupAliases',
  'accessClass',
  'timeoutMs',
  'transport',
]);
const ALLOWED_STDIO_KEYS = new Set(['type', 'command', 'args', 'env', 'cwd']);
const ALLOWED_HTTP_KEYS = new Set(['type', 'url', 'headers']);
const SECRET_REDACTED = '[redacted]';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(obj).every((key) => allowed.has(key));
}

/**
 * Byte/code-unit lexicographical comparison matching Rust `str::cmp` for ASCII identifiers
 * (unlike `localeCompare`, never reorders `-` vs `_` based on system locale).
 */
export function compareAsciiCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function joinWithSep(sep: '/' | '\\', parts: readonly string[]): string {
  const nonEmpty = parts.filter((part) => part.length > 0);
  if (nonEmpty.length === 0) return '';
  let rootPrefix = '';
  let startIndex = 0;
  const first = nonEmpty[0]!;
  if (sep === '/') {
    if (first === '/') {
      rootPrefix = '/';
      startIndex = 1;
    } else if (first.startsWith('/')) {
      rootPrefix = '/';
    }
  } else if (/^[a-zA-Z]:[\\/]?$/.test(first)) {
    rootPrefix = `${first.slice(0, 2)}\\`;
    startIndex = 1;
  } else if (first.startsWith('\\\\') || first.startsWith('//')) {
    rootPrefix = '\\\\';
  } else if (first.startsWith('\\') || first.startsWith('/')) {
    rootPrefix = '\\';
  }
  const cleaned: string[] = [];
  for (let i = startIndex; i < nonEmpty.length; i += 1) {
    let part = nonEmpty[i]!;
    if (sep === '\\') {
      part = part.replace(/\//g, '\\');
    }
    part = part.replace(/^[/\\]+/, '').replace(/[/\\]+$/, '');
    if (part) cleaned.push(part);
  }
  if (cleaned.length === 0) return rootPrefix;
  if (rootPrefix === '\\' || rootPrefix === '/' || rootPrefix === '\\\\' || /^[a-zA-Z]:\\$/.test(rootPrefix)) {
    return `${rootPrefix}${cleaned.join(sep)}`;
  }
  return cleaned.join(sep);
}

function detectPlatform(): NodeJS.Platform {
  return typeof process !== 'undefined' && process.platform ? process.platform : 'linux';
}

/**
 * Strip semantically inert trailing path separators and trailing `.` segments so
 * symlink checks always inspect the link itself rather than following `link/` or `link/.`.
 * Mirrors `normalize_discovery_dir_path` in `crates/imcodes-edge/src/external_mcp.rs`.
 */
export function normalizeDiscoveryDirPath(rawPath: string): string {
  let current = rawPath;
  while (true) {
    if (current.length > 1 && (current.endsWith('/') || current.endsWith('\\'))) {
      current = current.slice(0, -1);
      continue;
    }
    if (current.endsWith('/.') || current.endsWith('\\.')) {
      const trimmed = current.slice(0, -2);
      current = trimmed.length === 0 ? '/' : trimmed;
      continue;
    }
    break;
  }
  return current.length === 0 ? rawPath : current;
}

export interface ResolveExternalMcpDirOptions {
  dirOverride?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

/**
 * Resolve the canonical local External MCP discovery directory from explicit inputs.
 * An explicit empty/whitespace `envOverride` disables discovery completely (`null`).
 */
export function resolveExternalMcpDirFromInputs(inputs: {
  envOverride?: string;
  windowsLocalAppData?: string;
  xdgDataHome?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}): string | null {
  const platform = inputs.platform ?? detectPlatform();
  if (inputs.envOverride !== undefined) {
    const trimmed = inputs.envOverride.trim();
    if (!trimmed) return null;
    return normalizeDiscoveryDirPath(trimmed);
  }
  if (platform === 'win32') {
    const base = inputs.windowsLocalAppData?.trim();
    if (!base) return null;
    return normalizeDiscoveryDirPath(
      joinWithSep('\\', [base, EXTERNAL_MCP_SUBDIR_PARTS[0], EXTERNAL_MCP_SUBDIR_PARTS[1]]),
    );
  }
  const xdg = inputs.xdgDataHome?.trim();
  if (xdg) {
    return normalizeDiscoveryDirPath(
      joinWithSep('/', [xdg, EXTERNAL_MCP_SUBDIR_PARTS[0], EXTERNAL_MCP_SUBDIR_PARTS[1]]),
    );
  }
  const home = inputs.homeDir?.trim();
  if (!home) return null;
  return normalizeDiscoveryDirPath(
    joinWithSep('/', [home, '.local', 'share', EXTERNAL_MCP_SUBDIR_PARTS[0], EXTERNAL_MCP_SUBDIR_PARTS[1]]),
  );
}

/** Resolve the local External MCP discovery directory using `options` or current environment. */
export function resolveExternalMcpDir(options: ResolveExternalMcpDirOptions = {}): string | null {
  const env = options.env ?? (typeof process !== 'undefined' ? process.env : {});
  const envOverride = options.dirOverride !== undefined
    ? options.dirOverride
    : env[EXTERNAL_MCP_ENV_DIR_OVERRIDE];
  return resolveExternalMcpDirFromInputs({
    envOverride,
    windowsLocalAppData: env.LOCALAPPDATA,
    xdgDataHome: env.XDG_DATA_HOME,
    homeDir: options.homeDir ?? env.HOME,
    platform: options.platform ?? detectPlatform(),
  });
}

export function resolveExternalMcpRegistrationsDir(dir: string, platform: NodeJS.Platform = detectPlatform()): string {
  const sep = platform === 'win32' ? '\\' : '/';
  return joinWithSep(sep, [normalizeDiscoveryDirPath(dir), EXTERNAL_MCP_REGISTRATIONS_SUBDIR]);
}

export function resolveExternalMcpDescriptorPath(
  dir: string,
  sourceId: string,
  platform: NodeJS.Platform = detectPlatform(),
): string | null {
  if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId)) return null;
  const sep = platform === 'win32' ? '\\' : '/';
  return joinWithSep(sep, [normalizeDiscoveryDirPath(dir), `${sourceId}.json`]);
}

export function resolveExternalMcpRegistrationPath(
  dir: string,
  sourceId: string,
  platform: NodeJS.Platform = detectPlatform(),
): string | null {
  if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId)) return null;
  const sep = platform === 'win32' ? '\\' : '/';
  return joinWithSep(sep, [resolveExternalMcpRegistrationsDir(dir, platform), `${sourceId}.json`]);
}

/** Derive the canonical local IPC endpoint strictly from `dir` and a validated `sourceId`. */
export function resolveExternalMcpEndpoint(
  dir: string,
  sourceId: string,
  platform: NodeJS.Platform = detectPlatform(),
): string | null {
  if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId)) return null;
  if (platform === 'win32') {
    return `${EXTERNAL_MCP_PIPE_PREFIX}${sourceId}`;
  }
  return joinWithSep('/', [normalizeDiscoveryDirPath(dir), `${sourceId}.sock`]);
}

/**
 * Strip ASCII control characters (turning tabs/CR/LF into single spaces, dropping all other control chars),
 * trim surrounding spaces, and truncate cleanly to `maxUtf16Units` (matching Rust `sanitize_utf16_text`
 * in `crates/imcodes-edge/src/external_mcp.rs` code-unit for code-unit).
 */
export function sanitizeUtf16Text(raw: string, maxUtf16Units: number): string {
  let out = '';
  let units = 0;
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      if ((ch === '\t' || ch === '\r' || ch === '\n') && out.length > 0 && !out.endsWith(' ')) {
        if (units + 1 > maxUtf16Units) break;
        out += ' ';
        units += 1;
      }
      continue;
    }
    if (ch === ' ' && out.length === 0) {
      continue;
    }
    const chUnits = ch.length;
    if (units + chUnits > maxUtf16Units) break;
    out += ch;
    units += chUnits;
  }
  while (out.endsWith(' ')) {
    out = out.slice(0, -1);
  }
  return out;
}

/** Produce a bounded, secret-safe error code suitable for logs and CLI error output. */
export function sanitizeExternalMcpErrorCode(err: unknown, fallback = 'external_mcp_error'): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const head = raw.split(/[\s:]/, 1)[0]?.trim() ?? '';
  if (/^[a-zA-Z0-9._-]{1,64}$/.test(head)) {
    return head;
  }
  return fallback;
}

/** Canonical byte-exact serializer shared by `validateExternalMcpRegistration` and disk writers. */
export function serializeExternalMcpRegistration(registration: ExternalMcpRegistration): string {
  return JSON.stringify(registration);
}

function validateGroupAliases(rawAliases: unknown): ExternalMcpValidationResult<string[] | undefined> {
  if (rawAliases === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(rawAliases)) {
    return { ok: false, error: 'descriptor_invalid_group_aliases' };
  }
  if (rawAliases.length > EXTERNAL_MCP_MAX_ALIASES_PER_GROUP) {
    return { ok: false, error: 'descriptor_too_many_group_aliases' };
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of rawAliases) {
    if (typeof item !== 'string') {
      return { ok: false, error: 'descriptor_invalid_group_alias' };
    }
    if (utf8ByteLength(item) > EXTERNAL_MCP_MAX_GROUP_ALIAS_BYTES || item.length > EXTERNAL_MCP_MAX_ALIAS_LENGTH) {
      return { ok: false, error: 'descriptor_group_alias_too_large' };
    }
    const cleaned = sanitizeUtf16Text(item, EXTERNAL_MCP_MAX_ALIAS_LENGTH);
    if (!cleaned) {
      return { ok: false, error: 'descriptor_empty_group_alias' };
    }
    const lowered = cleaned.toLowerCase();
    if (!seen.has(lowered)) {
      seen.add(lowered);
      result.push(cleaned);
    }
  }
  return { ok: true, value: result.length > 0 ? result : undefined };
}

/** Strictly validate a v1 local provider descriptor JSON object. */
export function validateExternalMcpDescriptor(
  raw: unknown,
): ExternalMcpValidationResult<ExternalMcpDescriptor> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'descriptor_not_object' };
  }
  if (!hasOnlyKeys(raw, ALLOWED_DESCRIPTOR_KEYS)) {
    return { ok: false, error: 'descriptor_invalid_keys' };
  }
  if (raw.version !== EXTERNAL_MCP_PROTOCOL_VERSION) {
    return { ok: false, error: 'descriptor_invalid_version' };
  }
  const sourceId = typeof raw.sourceId === 'string' ? raw.sourceId : '';
  if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId)) {
    return { ok: false, error: 'descriptor_invalid_source_id' };
  }
  if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0 || raw.pid > 0xffffffff) {
    return { ok: false, error: 'descriptor_invalid_pid' };
  }
  const groupId = typeof raw.groupId === 'string' ? raw.groupId : '';
  if (!EXTERNAL_MCP_GROUP_ID_PATTERN.test(groupId)) {
    return { ok: false, error: 'descriptor_invalid_group_id' };
  }
  if (typeof raw.groupSummary !== 'string') {
    return { ok: false, error: 'descriptor_invalid_group_summary' };
  }
  if (utf8ByteLength(raw.groupSummary) > EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES) {
    return { ok: false, error: 'descriptor_group_summary_too_large' };
  }
  const groupSummary = sanitizeUtf16Text(raw.groupSummary, EXTERNAL_MCP_MAX_SUMMARY_LENGTH);
  if (!groupSummary) {
    return { ok: false, error: 'descriptor_empty_group_summary' };
  }
  const aliases = validateGroupAliases(raw.groupAliases);
  if (!aliases.ok) return aliases;

  return {
    ok: true,
    value: {
      version: EXTERNAL_MCP_PROTOCOL_VERSION,
      sourceId,
      pid: raw.pid,
      groupId,
      groupSummary,
      ...(aliases.value ? { groupAliases: aliases.value } : {}),
    },
  };
}

function validateStringRecord(raw: unknown, errorCode: string): ExternalMcpValidationResult<Record<string, string> | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isPlainObject(raw)) return { ok: false, error: errorCode };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k.trim() || typeof v !== 'string') {
      return { ok: false, error: errorCode };
    }
    out[k] = v;
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

/** Strictly validate a v1 declarative External MCP registration document. */
export function validateExternalMcpRegistration(
  raw: unknown,
): ExternalMcpValidationResult<ExternalMcpRegistration> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'registration_not_object' };
  }
  if (!hasOnlyKeys(raw, ALLOWED_REGISTRATION_KEYS)) {
    return { ok: false, error: 'registration_invalid_keys' };
  }
  if (raw.version !== EXTERNAL_MCP_PROTOCOL_VERSION) {
    return { ok: false, error: 'registration_invalid_version' };
  }
  const sourceId = typeof raw.sourceId === 'string' ? raw.sourceId : '';
  if (!EXTERNAL_MCP_SOURCE_ID_PATTERN.test(sourceId)) {
    return { ok: false, error: 'registration_invalid_source_id' };
  }
  const groupId = typeof raw.groupId === 'string' ? raw.groupId : '';
  if (!EXTERNAL_MCP_GROUP_ID_PATTERN.test(groupId)) {
    return { ok: false, error: 'registration_invalid_group_id' };
  }
  if (typeof raw.groupSummary !== 'string') {
    return { ok: false, error: 'registration_invalid_group_summary' };
  }
  if (utf8ByteLength(raw.groupSummary) > EXTERNAL_MCP_MAX_GROUP_SUMMARY_BYTES) {
    return { ok: false, error: 'registration_group_summary_too_large' };
  }
  const groupSummary = sanitizeUtf16Text(raw.groupSummary, EXTERNAL_MCP_MAX_SUMMARY_LENGTH);
  if (!groupSummary) {
    return { ok: false, error: 'registration_empty_group_summary' };
  }
  const aliases = validateGroupAliases(raw.groupAliases);
  if (!aliases.ok) return aliases;

  let accessClass: ExternalMcpAccessClass | undefined;
  if (raw.accessClass !== undefined) {
    if (
      raw.accessClass !== EXTERNAL_MCP_ACCESS_CLASS.VIEW
      && raw.accessClass !== EXTERNAL_MCP_ACCESS_CLASS.EXECUTE
    ) {
      return { ok: false, error: 'registration_invalid_access_class' };
    }
    accessClass = raw.accessClass;
  }

  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== 'number'
      || !Number.isInteger(raw.timeoutMs)
      || raw.timeoutMs < EXTERNAL_MCP_MIN_TIMEOUT_MS
      || raw.timeoutMs > EXTERNAL_MCP_MAX_TIMEOUT_MS
    ) {
      return { ok: false, error: 'registration_invalid_timeout_ms' };
    }
    timeoutMs = raw.timeoutMs;
  }

  if (!isPlainObject(raw.transport)) {
    return { ok: false, error: 'registration_invalid_transport' };
  }
  const transportType = raw.transport.type;
  let transport: ExternalMcpTransportConfig;
  if (transportType === EXTERNAL_MCP_TRANSPORT.STDIO) {
    if (!hasOnlyKeys(raw.transport, ALLOWED_STDIO_KEYS)) {
      return { ok: false, error: 'registration_invalid_transport_keys' };
    }
    const command = typeof raw.transport.command === 'string' ? raw.transport.command.trim() : '';
    if (!command) {
      return { ok: false, error: 'registration_missing_command' };
    }
    let args: string[] | undefined;
    if (raw.transport.args !== undefined) {
      if (!Array.isArray(raw.transport.args) || !raw.transport.args.every((item) => typeof item === 'string')) {
        return { ok: false, error: 'registration_invalid_args' };
      }
      args = [...raw.transport.args];
    }
    const envRes = validateStringRecord(raw.transport.env, 'registration_invalid_env');
    if (!envRes.ok) return envRes;
    let cwd: string | undefined;
    if (raw.transport.cwd !== undefined) {
      if (typeof raw.transport.cwd !== 'string' || !raw.transport.cwd.trim()) {
        return { ok: false, error: 'registration_invalid_cwd' };
      }
      cwd = raw.transport.cwd.trim();
    }
    transport = {
      type: EXTERNAL_MCP_TRANSPORT.STDIO,
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(envRes.value ? { env: envRes.value } : {}),
      ...(cwd ? { cwd } : {}),
    };
  } else if (transportType === EXTERNAL_MCP_TRANSPORT.HTTP) {
    if (!hasOnlyKeys(raw.transport, ALLOWED_HTTP_KEYS)) {
      return { ok: false, error: 'registration_invalid_transport_keys' };
    }
    const urlStr = typeof raw.transport.url === 'string' ? raw.transport.url.trim() : '';
    if (!urlStr) {
      return { ok: false, error: 'registration_missing_url' };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(urlStr);
    } catch {
      return { ok: false, error: 'registration_invalid_url' };
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { ok: false, error: 'registration_invalid_url_protocol' };
    }
    const headersRes = validateStringRecord(raw.transport.headers, 'registration_invalid_headers');
    if (!headersRes.ok) return headersRes;
    transport = {
      type: EXTERNAL_MCP_TRANSPORT.HTTP,
      url: parsedUrl.toString(),
      ...(headersRes.value ? { headers: headersRes.value } : {}),
    };
  } else {
    return { ok: false, error: 'registration_invalid_transport_type' };
  }

  const normalized: ExternalMcpRegistration = {
    version: EXTERNAL_MCP_PROTOCOL_VERSION,
    sourceId,
    groupId,
    groupSummary,
    ...(aliases.value ? { groupAliases: aliases.value } : {}),
    ...(accessClass ? { accessClass } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    transport,
  };
  if (utf8ByteLength(serializeExternalMcpRegistration(normalized)) > EXTERNAL_MCP_MAX_REGISTRATION_BYTES) {
    return { ok: false, error: 'registration_too_large' };
  }

  return {
    ok: true,
    value: normalized,
  };
}

function redactRecord(record: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!record) return undefined;
  const out: Record<string, string> = {};
  for (const key of Object.keys(record)) {
    out[key] = SECRET_REDACTED;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Redact all env values and HTTP header values before returning registration summaries to callers or CLI output. */
export function redactExternalMcpRegistration(
  registration: ExternalMcpRegistration,
): ExternalMcpRedactedRegistration {
  const accessClass = registration.accessClass ?? EXTERNAL_MCP_ACCESS_CLASS.EXECUTE;
  const timeoutMs = registration.timeoutMs ?? EXTERNAL_MCP_DEFAULT_TIMEOUT_MS;
  if (registration.transport.type === EXTERNAL_MCP_TRANSPORT.STDIO) {
    const redactedEnv = redactRecord(registration.transport.env);
    return {
      version: registration.version,
      sourceId: registration.sourceId,
      groupId: registration.groupId,
      groupSummary: registration.groupSummary,
      ...(registration.groupAliases ? { groupAliases: registration.groupAliases } : {}),
      accessClass,
      timeoutMs,
      transport: {
        type: EXTERNAL_MCP_TRANSPORT.STDIO,
        command: registration.transport.command,
        ...(registration.transport.args ? { args: registration.transport.args } : {}),
        ...(redactedEnv ? { env: redactedEnv } : {}),
        ...(registration.transport.cwd ? { cwd: registration.transport.cwd } : {}),
      },
    };
  }
  const redactedHeaders = redactRecord(registration.transport.headers);
  return {
    version: registration.version,
    sourceId: registration.sourceId,
    groupId: registration.groupId,
    groupSummary: registration.groupSummary,
    ...(registration.groupAliases ? { groupAliases: registration.groupAliases } : {}),
    accessClass,
    timeoutMs,
    transport: {
      type: EXTERNAL_MCP_TRANSPORT.HTTP,
      url: registration.transport.url,
      ...(redactedHeaders ? { headers: redactedHeaders } : {}),
    },
  };
}

/**
 * Normalize an arbitrary MCP tool name into a valid v1 tool name (`^[a-z][a-z0-9_]{1,63}$`).
 * If the raw name already matches, returns it unchanged.
 */
export function normalizeExternalMcpToolName(rawName: string, prefix?: string): string {
  const trimmed = rawName.trim();
  if (EXTERNAL_MCP_TOOL_NAME_PATTERN.test(trimmed)) return trimmed;
  let normalized = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (prefix) {
    const cleanPrefix = prefix.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    if (cleanPrefix && !normalized.startsWith(`${cleanPrefix}_`)) {
      normalized = `${cleanPrefix}_${normalized}`;
    }
  }
  if (!normalized || !/^[a-z]/.test(normalized)) {
    normalized = `t_${normalized}`;
  }
  let result = normalized.slice(0, 64).replace(/_+$/, '');
  if (result.length < 2) {
    result = `${result || 't'}_op`;
  }
  return result;
}

/** Ensure an upstream MCP tool `inputSchema` satisfies v1 root-object requirements. */
export function normalizeExternalMcpInputSchema(schema: unknown): Record<string, unknown> {
  if (!isPlainObject(schema)) {
    return { type: 'object', properties: {} };
  }
  const out: Record<string, unknown> = { ...schema };
  if (out.type === undefined) {
    out.type = 'object';
  }
  if (out.type === 'object' && out.properties === undefined) {
    out.properties = {};
  }
  return out;
}

export function isValidExternalMcpLocalRpcId(value: unknown): value is string {
  return typeof value === 'string' && EXTERNAL_MCP_CORRELATION_ID_PATTERN.test(value);
}
