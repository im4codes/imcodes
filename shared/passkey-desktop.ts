/**
 * Shared constants and strict loopback callback validators for Electron PC App
 * external-browser Passkey authentication (RFC 8252 + PKCE S256 proof of possession).
 */

export const DESKTOP_PASSKEY_CALLBACK_PATH = '/auth/callback' as const;
export const DESKTOP_PASSKEY_EXCHANGE_PATH = '/api/auth/passkey/desktop/exchange' as const;
export const DESKTOP_PASSKEY_STATE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
export const DESKTOP_PASSKEY_CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
export const DESKTOP_PASSKEY_EXCHANGE_VERIFIER_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
export const DESKTOP_PASSKEY_NONCE_PATTERN = /^[a-f0-9]{64}$/;
export const DESKTOP_PASSKEY_MIN_PORT = 1025;
export const DESKTOP_PASSKEY_MAX_PORT = 65535;

/**
 * Literal raw pre-parse guard so non-canonical IPv4 spellings (0177.0.0.1, 127.1, 2130706433),
 * dot-segments (/a/../auth/callback), empty userinfo (`http://@127.0.0.1`), or `#` fragments
 * are rejected BEFORE `new URL(...)` normalizes them.
 */
const RAW_DESKTOP_CALLBACK_PATTERN = /^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/auth\/callback(?:\?([^#]*))?$/;

export interface ParsedDesktopPasskeyCallback {
  origin: string;
  port: number;
  state: string | null;
  href: string;
}

export function isValidDesktopPasskeyState(value: unknown): value is string {
  return typeof value === 'string' && DESKTOP_PASSKEY_STATE_PATTERN.test(value);
}

export function isValidDesktopPasskeyCodeChallenge(value: unknown): value is string {
  return typeof value === 'string' && DESKTOP_PASSKEY_CODE_CHALLENGE_PATTERN.test(value);
}

export function encodeDesktopPasskeyExchangeToken(nonce: string, verifier: string): string {
  return `${nonce}.${verifier}`;
}

export function decodeDesktopPasskeyExchangeToken(
  token: unknown,
): { nonce: string; verifier: string } | null {
  if (typeof token !== 'string' || token.length < 10 || token.length > 512) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [nonce, verifier] = parts;
  if (!nonce || !verifier) return null;
  if (!DESKTOP_PASSKEY_NONCE_PATTERN.test(nonce)) return null;
  if (!DESKTOP_PASSKEY_EXCHANGE_VERIFIER_PATTERN.test(verifier)) return null;
  return { nonce, verifier };
}

/**
 * Strictly validate an Electron PC App passkey callback URL.
 * Accepts ONLY literal `http://127.0.0.1:<port>/auth/callback` with port 1025..65535,
 * optional `state` matching DESKTOP_PASSKEY_STATE_PATTERN, and NO credentials,
 * hash, non-canonical host spellings, dot-segments, or unexpected query parameters.
 */
export function parseDesktopPasskeyCallbackUrl(raw: unknown): ParsedDesktopPasskeyCallback | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) return null;
  if (raw.includes('#')) return null;
  const rawMatch = RAW_DESKTOP_CALLBACK_PATTERN.exec(raw);
  if (!rawMatch) return null;
  const rawQuery = rawMatch[2];
  if (rawQuery !== undefined && rawQuery.length === 0) return null;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:') return null;
  if (url.hostname !== '127.0.0.1') return null;
  if (url.username || url.password || url.hash) return null;
  if (!/^[0-9]{1,5}$/.test(url.port)) return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < DESKTOP_PASSKEY_MIN_PORT || port > DESKTOP_PASSKEY_MAX_PORT) {
    return null;
  }
  if (url.pathname !== DESKTOP_PASSKEY_CALLBACK_PATH) return null;

  const keys = Array.from(url.searchParams.keys());
  if (keys.length > 1 || (keys.length === 1 && keys[0] !== 'state')) return null;

  let state: string | null = null;
  if (keys.length === 1) {
    const allStates = url.searchParams.getAll('state');
    if (allStates.length !== 1) return null;
    const rawState = allStates[0];
    if (!isValidDesktopPasskeyState(rawState)) return null;
    state = rawState;
  }

  const origin = `http://127.0.0.1:${port}`;
  const href = state
    ? `${origin}${DESKTOP_PASSKEY_CALLBACK_PATH}?state=${encodeURIComponent(state)}`
    : `${origin}${DESKTOP_PASSKEY_CALLBACK_PATH}`;
  return {
    origin,
    port,
    state,
    href,
  };
}

export function isDesktopPasskeyCallbackUrl(raw: unknown): boolean {
  return parseDesktopPasskeyCallbackUrl(raw) !== null;
}

export function buildDesktopPasskeyCallbackRedirectUrl(
  validated: ParsedDesktopPasskeyCallback,
  params: { nonce?: string; userId?: string; error?: string },
): string {
  const url = new URL(`${validated.origin}${DESKTOP_PASSKEY_CALLBACK_PATH}`);
  if (validated.state) {
    url.searchParams.set('state', validated.state);
  }
  if (params.nonce) {
    url.searchParams.set('nonce', params.nonce);
  }
  if (params.userId) {
    url.searchParams.set('userId', params.userId);
  }
  if (params.error) {
    url.searchParams.set('error', params.error);
  }
  return url.toString();
}
