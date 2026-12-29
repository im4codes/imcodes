import { randomBytes, timingSafeEqual } from 'node:crypto';
import { HOOK_SESSION_CREDENTIAL_ENV, HOOK_SESSION_CREDENTIAL_HEADER } from '../../shared/hook-session-credential.js';
import { getSession } from '../store/session-store.js';

/** A fresh per-launch credential for a process session. */
export function mintHookCredential(): string {
  return randomBytes(32).toString('hex');
}

/** Environment entries carrying the credential into the launched process (empty when there is none). */
export function hookCredentialEnv(credential: string | undefined): Record<string, string> {
  return credential ? { [HOOK_SESSION_CREDENTIAL_ENV]: credential } : {};
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function sameHookCredential(expected: string, presented: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}

const pendingLaunchCredentials = new Map<string, { credential: string; token: symbol }>();

/**
 * Overlay a freshly rotated transport hookCredential strictly in memory while
 * `runtime.initialize()` runs, so fast MCP handshakes verify immediately without
 * persisting transient transport credentials onto the previous session record.
 * The returned disposer only removes the entry if this launch token still owns it.
 */
export function registerPendingHookCredential(sessionName: string, credential: string): () => void {
  const token = Symbol('pending-hook-credential');
  pendingLaunchCredentials.set(sessionName, { credential, token });
  return () => {
    if (pendingLaunchCredentials.get(sessionName)?.token === token) {
      pendingLaunchCredentials.delete(sessionName);
    }
  };
}

/** Effective expected credential: active in-memory launch overlay first, then stored record. */
export function getEffectiveHookCredential(sessionName: string): string | undefined {
  const pending = pendingLaunchCredentials.get(sessionName)?.credential;
  if (pending) return pending;
  return getSession(sessionName)?.hookCredential;
}

/**
 * May this request speak as `claimedSession`? A session with a stored credential only accepts a request that presents it; a session
 * without one (unknown name, transport session, legacy process) keeps the existing name-only behaviour, which the route handlers
 * still validate against the session store.
 */
export function hookClaimAllowed(
  claimedSession: string | undefined,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  if (!claimedSession) return true;
  const expected = getEffectiveHookCredential(claimedSession);
  if (!expected) return true;
  const presented = headerValue(headers[HOOK_SESSION_CREDENTIAL_HEADER]);
  return typeof presented === 'string' && presented.length > 0 && sameHookCredential(expected, presented);
}

/**
 * Strict proof check: true ONLY when `claimedSession` has a non-empty effective
 * `hookCredential` AND the request presents the matching secret.
 * Legacy/adopted sessions with no stored credential return `false` here so
 * `/send`, `/send-command`, and `/stop` fall back to untrusted external policy.
 */
export function hookCredentialMatches(
  claimedSession: string | undefined,
  headers: Record<string, string | string[] | undefined>,
): boolean {
  if (!claimedSession) return false;
  const expected = getEffectiveHookCredential(claimedSession)?.trim();
  if (!expected) return false;
  const presented = headerValue(headers[HOOK_SESSION_CREDENTIAL_HEADER]);
  return typeof presented === 'string' && presented.length > 0 && sameHookCredential(expected, presented);
}
