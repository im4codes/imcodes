import { TIMELINE_HISTORY_ERROR_REASONS } from './timeline-history-errors.js';

/**
 * Shared error codes returned by the external-relay desktop bridge
 * (`apps/pc-app/src/relay-bridge.ts`) and consumed by `web/src/multi-relay.ts`
 * and `web/src/api.ts`.
 *
 * `REQUEST_CANCELED` is re-exported from `TIMELINE_HISTORY_ERROR_REASONS` so
 * there is a single canonical definition of `'request_canceled'` across the
 * repository.
 */
export const EXTERNAL_RELAY_BRIDGE_ERRORS = {
  REQUEST_CANCELED: TIMELINE_HISTORY_ERROR_REASONS.REQUEST_CANCELED,
  REQUEST_TIMEOUT: 'request_timeout',
  BODY_TOO_LARGE: 'body_too_large',
  MISSING_CREDENTIAL: 'missing_credential',
  MISSING_CREDENTIALS: 'missing_credentials',
  UNTRUSTED_ORIGIN: 'untrusted_origin',
  INVALID_ORIGIN: 'invalid_origin',
  INVALID_PATH: 'invalid_path',
  INVALID_METHOD: 'invalid_method',
  INVALID_BODY: 'invalid_body',
  INVALID_REQUEST_ID: 'invalid_request_id',
  UNEXPECTED_REDIRECT: 'unexpected_redirect',
  PASSWORD_CHANGE_REQUIRED: 'password_change_required',
  INVALID_LOGIN_RESPONSE: 'invalid_login_response',
  INVALID_API_KEY: 'invalid_api_key',
  NOT_SIGNED_IN: 'not_signed_in',
  UNTRUSTED_SENDER: 'untrusted_sender',
  UPLOAD_FAILED: 'upload_failed',
  LOGIN_FAILED: 'login_failed',
  VERIFY_FAILED: 'verify_failed',
  FETCH_FAILED: 'fetch_failed',
} as const;

export type ExternalRelayBridgeError =
  (typeof EXTERNAL_RELAY_BRIDGE_ERRORS)[keyof typeof EXTERNAL_RELAY_BRIDGE_ERRORS];
