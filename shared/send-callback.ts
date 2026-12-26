/**
 * Shared contract for dual-mode `imcodes send` external callbacks:
 * 1. Deterministic Webhook Mode: `--callback <url>` (+ optional `--callback-meta <json>`,
 *    repeatable `--callback-header <name:value>`, `--callback-timeout <seconds>`).
 * 2. AI-Driven Callback Doc Mode (standalone or combined with `--callback`):
 *    `--callback-doc <text-or-file>` (+ optional `--callback-meta <json>`).
 *
 * Distinct from `--reply` (which is strictly for managed session-to-session replies
 * and requires `IMCODES_SESSION`). Uses a dedicated daemon hook path
 * (`SEND_CALLBACK_HOOK_PATH`) so older daemons fail closed with HTTP 404 instead of
 * silently ignoring callback options.
 */

export const SEND_CALLBACK_HOOK_PATH = '/send-callback' as const;

export const SEND_CALLBACK_FIELD = 'callback' as const;

export const SEND_CALLBACK_CLI_FLAGS = {
  URL: '--callback',
  META: '--callback-meta',
  DOC: '--callback-doc',
  HEADER: '--callback-header',
  TIMEOUT: '--callback-timeout',
} as const;

export const SEND_CALLBACK_EVENT = 'send.callback' as const;

export const SEND_CALLBACK_DOC_HEADER = '[External Callback Instructions]' as const;

export const SEND_CALLBACK_STATUSES = {
  COMPLETED: 'completed',
  ERROR: 'error',
  TIMEOUT: 'timeout',
} as const;

export type SendCallbackStatus = typeof SEND_CALLBACK_STATUSES[keyof typeof SEND_CALLBACK_STATUSES];

export const SEND_CALLBACK_LIMITS = {
  MAX_URL_CHARS: 2048,
  MAX_HEADERS: 8,
  MAX_HEADER_VALUE_CHARS: 2048,
  MAX_META_BYTES: 8192,
  MAX_DOC_BYTES: 16384,
  DEFAULT_TIMEOUT_SEC: 600,
  MIN_TIMEOUT_SEC: 5,
  MAX_TIMEOUT_SEC: 3600,
  MAX_REPLY_BYTES: 65536,
  HTTP_TIMEOUT_MS: 15000,
  MAX_ACTIVE_WATCHERS: 256,
  RETRY_DELAYS_MS: [1000, 3000] as readonly number[],
} as const;

export const SEND_CALLBACK_FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
]);

export const SEND_CALLBACK_USER_AGENT = 'imcodes-send-callback/1' as const;

export const SEND_CALLBACK_NO_FALLBACK_NOTE =
  'the message was NOT sent (--callback/--callback-doc never falls back to /send or direct tmux input)' as const;

export const SEND_CALLBACK_ERRORS = {
  REQUIRES_DEDICATED_PATH: `callback requires ${SEND_CALLBACK_HOOK_PATH}`,
  INVALID_CALLBACK: `callback must be an object specifying ${SEND_CALLBACK_CLI_FLAGS.URL} and/or ${SEND_CALLBACK_CLI_FLAGS.DOC}`,
  DOC_OR_URL_REQUIRED: `callback requires at least one of ${SEND_CALLBACK_CLI_FLAGS.URL} or ${SEND_CALLBACK_CLI_FLAGS.DOC}`,
  INVALID_URL: `callback url must be a valid http:// or https:// URL up to ${SEND_CALLBACK_LIMITS.MAX_URL_CHARS} characters with no whitespace or control characters`,
  WITH_REPLY: `${SEND_CALLBACK_CLI_FLAGS.URL}/${SEND_CALLBACK_CLI_FLAGS.DOC} cannot be combined with --reply (--reply is for internal session-to-session replies)`,
  WITH_COMMAND: `${SEND_CALLBACK_CLI_FLAGS.URL}/${SEND_CALLBACK_CLI_FLAGS.DOC} cannot be combined with --command`,
  WITH_STOP: `${SEND_CALLBACK_CLI_FLAGS.URL}/${SEND_CALLBACK_CLI_FLAGS.DOC} cannot be combined with /stop`,
  HEADER_WITHOUT_URL: `${SEND_CALLBACK_CLI_FLAGS.HEADER} requires ${SEND_CALLBACK_CLI_FLAGS.URL}`,
  TIMEOUT_WITHOUT_URL: `${SEND_CALLBACK_CLI_FLAGS.TIMEOUT} requires ${SEND_CALLBACK_CLI_FLAGS.URL}`,
  META_WITHOUT_TARGET: `${SEND_CALLBACK_CLI_FLAGS.META} requires ${SEND_CALLBACK_CLI_FLAGS.URL} or ${SEND_CALLBACK_CLI_FLAGS.DOC}`,
  INVALID_META: `${SEND_CALLBACK_CLI_FLAGS.META} must be a valid JSON object (non-null, non-array)`,
  META_TOO_LARGE: `${SEND_CALLBACK_CLI_FLAGS.META} must be at most ${SEND_CALLBACK_LIMITS.MAX_META_BYTES} UTF-8 bytes`,
  INVALID_DOC: `${SEND_CALLBACK_CLI_FLAGS.DOC} must be a non-empty UTF-8 string`,
  DOC_TOO_LARGE: `${SEND_CALLBACK_CLI_FLAGS.DOC} must be at most ${SEND_CALLBACK_LIMITS.MAX_DOC_BYTES} UTF-8 bytes`,
  DOC_FILE_NOT_FOUND: `${SEND_CALLBACK_CLI_FLAGS.DOC} file not found`,
  DOC_FILE_INVALID: `${SEND_CALLBACK_CLI_FLAGS.DOC} path must be a readable UTF-8 regular file (not a directory or binary file)`,
  INVALID_HEADER_FORMAT: 'callback header must be in "Name: value" format',
  INVALID_HEADER_NAME: 'callback header name must be a valid HTTP header token',
  INVALID_HEADER_VALUE: `callback header value must be at most ${SEND_CALLBACK_LIMITS.MAX_HEADER_VALUE_CHARS} characters with no CR, LF, or NUL bytes`,
  FORBIDDEN_HEADER: 'callback header name is forbidden (host, content-length, transfer-encoding, connection)',
  TOO_MANY_HEADERS: `callback supports at most ${SEND_CALLBACK_LIMITS.MAX_HEADERS} custom headers`,
  INVALID_HEADERS_OBJECT: 'callback headers must be an object mapping header names to string values',
  INVALID_TIMEOUT: `callback timeout must be an integer between ${SEND_CALLBACK_LIMITS.MIN_TIMEOUT_SEC} and ${SEND_CALLBACK_LIMITS.MAX_TIMEOUT_SEC} seconds`,
  CAPACITY_EXCEEDED: `too many active send callbacks (limit ${SEND_CALLBACK_LIMITS.MAX_ACTIVE_WATCHERS}); retry later`,
  FORBIDDEN_PARTICIPANT: 'shared-session participant turns cannot register external send callbacks',
  UNSUPPORTED_DAEMON: `the running daemon does not support ${SEND_CALLBACK_CLI_FLAGS.URL}/${SEND_CALLBACK_CLI_FLAGS.DOC} (upgrade the daemon); ${SEND_CALLBACK_NO_FALLBACK_NOTE}`,
  NO_HOOK: `no running daemon hook server was found; ${SEND_CALLBACK_NO_FALLBACK_NOTE}`,
  UNREACHABLE: `the daemon hook server is unreachable; ${SEND_CALLBACK_NO_FALLBACK_NOTE}`,
  TIMEOUT: `the daemon hook server timed out; ${SEND_CALLBACK_NO_FALLBACK_NOTE}`,
  INVALID_RESPONSE: `the daemon hook server sent an unreadable response; ${SEND_CALLBACK_NO_FALLBACK_NOTE}`,
} as const;

export interface SendCallbackConfig {
  url?: string;
  meta?: Record<string, unknown>;
  doc?: string;
  headers?: Record<string, string>;
  timeoutSec?: number;
}

export interface SendCallbackPayload {
  event: typeof SEND_CALLBACK_EVENT;
  dispatchId: string;
  messageId: string;
  session: string;
  label?: string;
  status: SendCallbackStatus;
  reply: string;
  meta?: Record<string, unknown>;
  error?: string;
  ts: number;
}

const HTTP_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_WS_RE = /[\s\u0000-\u001f\u007f]/;
const HEADER_BAD_VALUE_RE = /[\r\n\0]/;

export type ParsedCallbackHeader =
  | { ok: true; name: string; value: string }
  | { ok: false; error: string };

export type ParsedCallbackMeta =
  | { ok: true; meta: Record<string, unknown> }
  | { ok: false; error: string };

/** Parse and validate one `--callback-header "Name: value"` entry. */
export function parseCallbackHeaderEntry(raw: string): ParsedCallbackHeader {
  if (typeof raw !== 'string') {
    return { ok: false, error: SEND_CALLBACK_ERRORS.INVALID_HEADER_FORMAT };
  }
  const sep = raw.indexOf(':');
  if (sep <= 0) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.INVALID_HEADER_FORMAT };
  }
  const name = raw.slice(0, sep).trim();
  const value = raw.slice(sep + 1).trim();
  return validateCallbackHeaderPair(name, value);
}

/** Validate a header name/value pair against RFC token, CRLF, length, and hop-by-hop rules. */
export function validateCallbackHeaderPair(name: string, value: string): ParsedCallbackHeader {
  if (typeof name !== 'string' || !HTTP_HEADER_TOKEN_RE.test(name) || HEADER_BAD_VALUE_RE.test(name)) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.INVALID_HEADER_NAME };
  }
  if (SEND_CALLBACK_FORBIDDEN_HEADERS.has(name.toLowerCase())) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.FORBIDDEN_HEADER };
  }
  if (typeof value !== 'string' || value.length > SEND_CALLBACK_LIMITS.MAX_HEADER_VALUE_CHARS || HEADER_BAD_VALUE_RE.test(value)) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.INVALID_HEADER_VALUE };
  }
  return { ok: true, name, value };
}

/** Parse and validate `--callback-meta <json>` as a plain JSON object within `MAX_META_BYTES`. */
export function parseCallbackMetaJson(raw: string): ParsedCallbackMeta {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, error: SEND_CALLBACK_ERRORS.INVALID_META };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: SEND_CALLBACK_ERRORS.INVALID_META };
  }
  const err = validateCallbackMetaObject(parsed);
  if (err) return { ok: false, error: err };
  return { ok: true, meta: parsed as Record<string, unknown> };
}

function validateCallbackMetaObject(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return SEND_CALLBACK_ERRORS.INVALID_META;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return SEND_CALLBACK_ERRORS.INVALID_META;
  }
  if (typeof serialized !== 'string') return SEND_CALLBACK_ERRORS.INVALID_META;
  if (Buffer.byteLength(serialized, 'utf8') > SEND_CALLBACK_LIMITS.MAX_META_BYTES) {
    return SEND_CALLBACK_ERRORS.META_TOO_LARGE;
  }
  return null;
}

/** Validate an http:// or https:// callback URL string. */
export function isValidCallbackUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > SEND_CALLBACK_LIMITS.MAX_URL_CHARS) {
    return false;
  }
  if (CONTROL_OR_WS_RE.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface SendCallbackValidationInput {
  callback?: unknown;
  reply?: unknown;
  command?: unknown;
  message?: unknown;
}

/**
 * Single shared validator for dual-mode callback requests across CLI, hook server, and tests.
 * Returns an error string from `SEND_CALLBACK_ERRORS`, or `null` when valid.
 */
export function validateSendCallbackRequest(input: SendCallbackValidationInput): string | null {
  if (input.reply === true) return SEND_CALLBACK_ERRORS.WITH_REPLY;
  if (input.command === true) return SEND_CALLBACK_ERRORS.WITH_COMMAND;
  if (typeof input.message === 'string' && input.message.trim() === '/stop') {
    return SEND_CALLBACK_ERRORS.WITH_STOP;
  }
  const cb = input.callback;
  if (!cb || typeof cb !== 'object' || Array.isArray(cb)) {
    return SEND_CALLBACK_ERRORS.INVALID_CALLBACK;
  }
  const rec = cb as Record<string, unknown>;
  const hasUrl = rec.url !== undefined;
  const hasDoc = rec.doc !== undefined;
  if (!hasUrl && !hasDoc) {
    if (rec.headers !== undefined) return SEND_CALLBACK_ERRORS.HEADER_WITHOUT_URL;
    if (rec.timeoutSec !== undefined) return SEND_CALLBACK_ERRORS.TIMEOUT_WITHOUT_URL;
    if (rec.meta !== undefined) return SEND_CALLBACK_ERRORS.META_WITHOUT_TARGET;
    return SEND_CALLBACK_ERRORS.DOC_OR_URL_REQUIRED;
  }
  if (hasUrl && !isValidCallbackUrl(rec.url)) {
    return SEND_CALLBACK_ERRORS.INVALID_URL;
  }
  if (hasDoc) {
    if (typeof rec.doc !== 'string' || rec.doc.trim().length === 0) {
      return SEND_CALLBACK_ERRORS.INVALID_DOC;
    }
    if (Buffer.byteLength(rec.doc, 'utf8') > SEND_CALLBACK_LIMITS.MAX_DOC_BYTES) {
      return SEND_CALLBACK_ERRORS.DOC_TOO_LARGE;
    }
  }
  if (rec.meta !== undefined) {
    const metaErr = validateCallbackMetaObject(rec.meta);
    if (metaErr) return metaErr;
  }
  if (rec.headers !== undefined) {
    if (!hasUrl) return SEND_CALLBACK_ERRORS.HEADER_WITHOUT_URL;
    if (!rec.headers || typeof rec.headers !== 'object' || Array.isArray(rec.headers)) {
      return SEND_CALLBACK_ERRORS.INVALID_HEADERS_OBJECT;
    }
    const entries = Object.entries(rec.headers as Record<string, unknown>);
    if (entries.length > SEND_CALLBACK_LIMITS.MAX_HEADERS) {
      return SEND_CALLBACK_ERRORS.TOO_MANY_HEADERS;
    }
    for (const [k, v] of entries) {
      if (typeof v !== 'string') return SEND_CALLBACK_ERRORS.INVALID_HEADER_VALUE;
      const checked = validateCallbackHeaderPair(k, v);
      if (!checked.ok) return checked.error;
    }
  }
  if (rec.timeoutSec !== undefined) {
    if (!hasUrl) return SEND_CALLBACK_ERRORS.TIMEOUT_WITHOUT_URL;
    if (
      typeof rec.timeoutSec !== 'number'
      || !Number.isFinite(rec.timeoutSec)
      || !Number.isInteger(rec.timeoutSec)
      || rec.timeoutSec < SEND_CALLBACK_LIMITS.MIN_TIMEOUT_SEC
      || rec.timeoutSec > SEND_CALLBACK_LIMITS.MAX_TIMEOUT_SEC
    ) {
      return SEND_CALLBACK_ERRORS.INVALID_TIMEOUT;
    }
  }
  return null;
}

/**
 * Deterministic formatted section appended to the AI message envelope when `--callback-doc`
 * is provided. Never includes `callback.headers` or webhook auth secrets.
 */
export function formatSendCallbackDocBlock(
  doc: string,
  meta?: Record<string, unknown>,
  hasWebhookUrl?: boolean,
): string {
  const parts: string[] = [SEND_CALLBACK_DOC_HEADER, doc.trim()];
  if (meta !== undefined) {
    parts.push(`Callback parameters (meta): ${JSON.stringify(meta)}`);
  }
  if (hasWebhookUrl) {
    parts.push('Note: The daemon will also automatically POST your final reply (and meta) to the configured webhook URL when this turn finishes.');
  }
  return parts.join('\n\n');
}

/** Truncate a string to at most `maxBytes` UTF-8 bytes without splitting code points or surrogate pairs. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return text.slice(0, end);
}
