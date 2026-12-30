import { normalizeRelayOrigin } from '../multi-relay.js';

export const TERMINAL_HTTP_STATUS_CODES = new Set<number>([400, 401, 403, 404, 405, 409, 410, 413, 422]);
export const TRANSIENT_HTTP_STATUS_CODES = new Set<number>([408, 425, 429, 500, 502, 503, 504]);

export const RETRYABLE_COMMAND_FAILED_REASONS = new Set<string>([
  'daemon_offline',
  'server_offline',
  'daemon_disconnected',
  'ack_timeout',
  'timeout',
]);

export const TERMINAL_SESSION_SEND_ERROR_CODES = new Set<string>([
  'session_not_found',
  'unauthorized',
  'forbidden',
  'message_too_large',
  'invalid_request',
  'invalid_payload',
  'payload_too_large',
  'unsupported_command',
  'outbound_message_too_large',
]);

const TERMINAL_MESSAGE_PATTERN = /websocket target server mismatch|outbound_message_too_large|session_not_found|message_too_large|payload_too_large|invalid_request|invalid_payload|unauthorized|forbidden/iu;
const TRANSIENT_MESSAGE_PATTERN = /websocket not connected|failed to fetch|load failed|networkerror|network request failed|fetch failed|econnreset|econnrefused|etimedout|enotfound|enetunreach|ehostunreach|socket hang up|offline|disconnected|reconnecting|daemon_offline|server_offline|daemon_disconnected|ack_timeout|timeout|aborted/iu;

function readErrorStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const status = (err as { status?: unknown }).status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : null;
}

function readErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const obj = err as { errorCode?: unknown; code?: unknown };
  const raw = typeof obj.errorCode === 'string' && obj.errorCode.trim()
    ? obj.errorCode
    : typeof obj.code === 'string'
      ? obj.code
      : '';
  return raw.trim().toLowerCase();
}

function readErrorName(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  const name = (err as { name?: unknown }).name;
  return typeof name === 'string' ? name : '';
}

export function formatSessionSendErrorMessage(err: unknown, fallback = 'Send failed'): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === 'string' && err.trim()) return err.trim();
  return fallback;
}

export function isRetryableCommandFailedReason(reason: unknown): boolean {
  if (typeof reason !== 'string') return true;
  const normalized = reason.trim().toLowerCase();
  if (!normalized) return true;
  return RETRYABLE_COMMAND_FAILED_REASONS.has(normalized);
}

/**
 * Classify whether a session.send failure is a terminal semantic/auth/validation
 * rejection (which should surface a failure badge and stop retrying) versus a
 * transient connectivity/offline/reconnect error (which MUST stay pending and
 * automatically retry until the connection recovers).
 */
export function isTerminalSessionSendError(err: unknown): boolean {
  const status = readErrorStatus(err);
  if (status !== null) {
    if (TRANSIENT_HTTP_STATUS_CODES.has(status) || status >= 500) return false;
    if (TERMINAL_HTTP_STATUS_CODES.has(status)) return true;
    if (status >= 400 && status < 500) return true;
  }

  const code = readErrorCode(err);
  if (code) {
    if (RETRYABLE_COMMAND_FAILED_REASONS.has(code)) return false;
    if (TERMINAL_SESSION_SEND_ERROR_CODES.has(code)) return true;
  }

  const name = readErrorName(err);
  if (name === 'TypeError' || name === 'AbortError' || name === 'TimeoutError') {
    return false;
  }

  const message = formatSessionSendErrorMessage(err, '');
  if (!message) return false;

  if (TERMINAL_MESSAGE_PATTERN.test(message)) return true;
  if (TRANSIENT_MESSAGE_PATTERN.test(message)) return false;

  // Check plain string HTTP status errors like "HTTP 503" / "API 403: forbidden".
  const httpStatusMatch = /\b(?:HTTP|API)\s+(\d{3})\b/iu.exec(message);
  if (httpStatusMatch) {
    const parsedStatus = Number(httpStatusMatch[1]);
    if (TRANSIENT_HTTP_STATUS_CODES.has(parsedStatus) || parsedStatus >= 500) return false;
    if (TERMINAL_HTTP_STATUS_CODES.has(parsedStatus) || (parsedStatus >= 400 && parsedStatus < 500)) return true;
  }

  // Unknown transport/runtime exceptions during reconnect must fail safe to
  // retryable so a user message is never silently swallowed or prematurely marked red.
  return false;
}

export function normalizeSendScopeRelay(relayOrigin: string | null | undefined): string | null {
  return relayOrigin ? normalizeRelayOrigin(relayOrigin) : null;
}
