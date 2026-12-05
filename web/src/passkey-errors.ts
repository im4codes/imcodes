import * as simplewebauthnBrowser from '@simplewebauthn/browser';

export const PASSKEY_SLOW_PROMPT_MS = 7000;

/**
 * Safely abort an in-flight `@simplewebauthn/browser` WebAuthn ceremony so a
 * subsequent WebAuthn request or fallback login flow is never blocked.
 */
export function cancelWebAuthnCeremony(): void {
  try {
    (
      simplewebauthnBrowser as {
        WebAuthnAbortService?: { cancelCeremony?: () => void };
      }
    ).WebAuthnAbortService?.cancelCeremony?.();
  } catch {
    // Ignore abort errors in restricted environments or partial mocks
  }
}

export type PasskeyErrorTranslationKey =
  | 'login.passkey_https_required'
  | 'login.passkey_unsupported'
  | 'login.passkey_slow_prompt'
  | 'login.passkey_security_error'
  | 'login.passkey_not_supported_error'
  | 'login.passkey_cancelled'
  | 'login.passkey_invalid_state'
  | 'login.passkey_server_url_invalid'
  | 'login.passkey_not_found'
  | 'login.passkey_error'
  | 'login.nonce_exchange_failed'
  | 'passkey.add_error';

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

/**
 * Validate `serverUrl` before opening the native ASWebAuthenticationSession /
 * Custom Tabs flow for Passkey auth. Non-localhost HTTP URLs cannot run WebAuthn.
 */
export function validateNativePasskeyServerUrl(
  serverUrl: string | null | undefined,
): { valid: true; url: URL } | { valid: false; key: PasskeyErrorTranslationKey } {
  const trimmed = serverUrl?.trim();
  if (!trimmed) {
    return { valid: false, key: 'login.passkey_server_url_invalid' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, key: 'login.passkey_server_url_invalid' };
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    return { valid: false, key: 'login.passkey_https_required' };
  }
  return { valid: true, url: parsed };
}

/**
 * Preflight check for browser WebAuthn availability and secure context before
 * calling `/begin` or `@simplewebauthn/browser`.
 */
export function checkBrowserWebAuthnSupport(): PasskeyErrorTranslationKey | null {
  if (typeof window === 'undefined') {
    return 'login.passkey_unsupported';
  }
  const isSecureCtx = (window as { isSecureContext?: unknown }).isSecureContext;
  if (isSecureCtx === false) {
    return 'login.passkey_https_required';
  }
  if (
    isSecureCtx === undefined
    && window.location?.protocol === 'http:'
    && window.location.hostname
    && !isLoopbackHost(window.location.hostname)
  ) {
    return 'login.passkey_https_required';
  }
  if (!window.PublicKeyCredential) {
    return 'login.passkey_unsupported';
  }
  const creds = typeof navigator !== 'undefined' ? navigator.credentials : undefined;
  if (!creds || typeof creds.get !== 'function' || typeof creds.create !== 'function') {
    return 'login.passkey_unsupported';
  }
  return null;
}

/**
 * Map a WebAuthn / `@simplewebauthn/browser` / bridge / callback error into a
 * specific localized i18n key rather than an opaque generic failure.
 */
export function classifyPasskeyError(
  err: unknown,
  fallbackKey: PasskeyErrorTranslationKey = 'login.passkey_error',
): PasskeyErrorTranslationKey {
  if (typeof err === 'string') {
    return classifyPasskeyErrorString(err, fallbackKey);
  }
  const obj = (err && typeof err === 'object') ? (err as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    message?: unknown;
    cause?: { name?: unknown; message?: unknown } | unknown;
  }) : null;

  if (obj && typeof obj.status === 'number' && obj.status === 404) {
    return 'login.passkey_not_found';
  }

  const cause = (obj?.cause && typeof obj.cause === 'object')
    ? (obj.cause as { name?: unknown; message?: unknown })
    : null;
  const parts = [
    typeof obj?.name === 'string' ? obj.name : '',
    typeof obj?.code === 'string' ? obj.code : '',
    typeof cause?.name === 'string' ? cause.name : '',
    typeof obj?.message === 'string' ? obj.message : '',
    typeof cause?.message === 'string' ? cause.message : '',
    err instanceof Error ? err.message : '',
  ]
    .filter(Boolean)
    .join(' ');

  return classifyPasskeyErrorString(parts || String(err ?? ''), fallbackKey);
}

function classifyPasskeyErrorString(
  raw: string,
  fallbackKey: PasskeyErrorTranslationKey,
): PasskeyErrorTranslationKey {
  const lower = raw.toLowerCase();
  if (!lower) return fallbackKey;
  if (
    lower.includes('https_required')
    || lower.includes('secure context')
    || lower.includes('requires https')
  ) {
    return 'login.passkey_https_required';
  }
  if (lower.includes('securityerror') || lower.includes('security_error') || lower.includes('rp id')) {
    return 'login.passkey_security_error';
  }
  if (lower.includes('notsupportederror') || lower.includes('not_supported') || lower.includes('unsupported')) {
    return 'login.passkey_not_supported_error';
  }
  if (
    lower.includes('invalidstateerror')
    || lower.includes('invalid_state')
    || lower.includes('error_authenticator_previously_registered')
  ) {
    return 'login.passkey_invalid_state';
  }
  if (lower.includes('passkey_not_found') || lower.includes('no passkey')) {
    return 'login.passkey_not_found';
  }
  if (
    lower.includes('notallowederror')
    || lower.includes('not allowed')
    || lower.includes('error_ceremony_aborted')
    || lower.includes('aborterror')
    || lower.includes('cancel')
  ) {
    return 'login.passkey_cancelled';
  }
  return fallbackKey;
}

/**
 * Returns true if the native `ASWebAuthenticationSession` / Custom Tabs call
 * failed purely because the user dismissed/cancelled the auth sheet.
 */
export function isNativeAuthSheetCancellation(err: unknown): boolean {
  const raw = err instanceof Error ? `${err.name} ${err.message}` : String(err ?? '');
  const lower = raw.toLowerCase();
  return lower.includes('cancel');
}
