import { normalizeRelayOrigin } from '../multi-relay.js';
import { FS_READ_ERROR_CODES } from '@shared/fs-read-error-codes.js';

/** Exact error message thrown by `WsClient.serializeOutboundMessage` / `sendUrgent`. */
export const WS_OUTBOUND_MESSAGE_TOO_LARGE = 'Message too large';
export const WS_TARGET_SERVER_MISMATCH = 'WebSocket target server mismatch';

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
  FS_READ_ERROR_CODES.INVALID_REQUEST,
  'invalid_payload',
  'payload_too_large',
  'unsupported_command',
  'outbound_message_too_large',
]);

const TERMINAL_MESSAGE_PATTERN = /websocket target server mismatch|outbound_message_too_large|message too large|session_not_found|message_too_large|payload_too_large|invalid_request|invalid_payload|unauthorized|forbidden|unsupported_command/iu;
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

/**
 * Determine whether a `command.failed` frame is retryable.
 * Respects explicit `retryable: true` (including transient `daemon_error`
 * restarts) while keeping explicit terminal reasons/codes non-retryable.
 */
export function isRetryableCommandFailedReason(reason: unknown, retryable?: unknown): boolean {
  if (typeof reason === 'string') {
    const normalized = reason.trim().toLowerCase();
    if (TERMINAL_SESSION_SEND_ERROR_CODES.has(normalized)) return false;
    if (RETRYABLE_COMMAND_FAILED_REASONS.has(normalized)) return true;
  }
  if (retryable === true) return true;
  if (retryable === false) return false;
  if (typeof reason !== 'string' || !reason.trim()) return true;
  return false;
}

/**
 * Classify whether a session.send failure is a terminal semantic/auth/validation
 * rejection (must surface actionable failure and stop retrying) versus a
 * transient connectivity/offline/reconnect error (must stay pending and retry).
 * Always checks terminal indicators BEFORE transient indicators.
 */
export function isTerminalSessionSendError(err: unknown): boolean {
  const status = readErrorStatus(err);
  if (status !== null) {
    if (TERMINAL_HTTP_STATUS_CODES.has(status)) return true;
    if (TRANSIENT_HTTP_STATUS_CODES.has(status) || status >= 500) return false;
    if (status >= 400 && status < 500) return true;
  }

  const code = readErrorCode(err);
  if (code) {
    if (TERMINAL_SESSION_SEND_ERROR_CODES.has(code)) return true;
    if (RETRYABLE_COMMAND_FAILED_REASONS.has(code)) return false;
  }

  const message = formatSessionSendErrorMessage(err, '');
  if (message) {
    if (message === WS_OUTBOUND_MESSAGE_TOO_LARGE || message === WS_TARGET_SERVER_MISMATCH) {
      return true;
    }
    if (TERMINAL_MESSAGE_PATTERN.test(message)) return true;
    const httpStatusMatch = /\b(?:HTTP|API)\s+(\d{3})\b/iu.exec(message);
    if (httpStatusMatch) {
      const parsedStatus = Number(httpStatusMatch[1]);
      if (TERMINAL_HTTP_STATUS_CODES.has(parsedStatus)) return true;
      if (TRANSIENT_HTTP_STATUS_CODES.has(parsedStatus) || parsedStatus >= 500) return false;
      if (parsedStatus >= 400 && parsedStatus < 500) return true;
    }
  }

  const name = readErrorName(err);
  if (name === 'TypeError' || name === 'AbortError' || name === 'TimeoutError') {
    return false;
  }

  if (message && TRANSIENT_MESSAGE_PATTERN.test(message)) return false;

  // Unknown transport/runtime exceptions during reconnect fail safe to retryable.
  return false;
}

export function normalizeSendScopeRelay(relayOrigin: string | null | undefined): string | null {
  return relayOrigin ? normalizeRelayOrigin(relayOrigin) : null;
}
