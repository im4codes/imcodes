import type { Context } from 'hono';
import type { Env } from '../env.js';
import { AUTH_ERROR_CODES, type AuthErrorCode } from '../../../shared/auth-error-codes.js';
import { AUTH_IDENTITY_ERRORS } from '../../../shared/auth-identity.js';
import { hasChangedClientIdentity, resolveBearerOutcome } from '../security/authorization.js';
import {
  createBearerAccountSession,
  nativeShellIssuer,
  resolveBrowserAccountSession,
  resolveNativeShellSession,
  type AccountSession,
  type AccountSessionResolution,
} from '../services/remote-desktop-account-auth.js';

type AccountRouteContext = Pick<Context<{ Bindings: Env }>, 'req' | 'env'>;

/**
 * Resolve the account session used by remote-desktop Owner operations, preserving
 * structured denial outcomes (such as `password_change_required`).
 */
export async function resolveRemoteDesktopAccountSessionOutcome(
  c: AccountRouteContext,
): Promise<AccountSessionResolution> {
  const authorization = c.req.header('authorization');
  let denied: AuthErrorCode | undefined;
  if (authorization === undefined) {
    const session = await resolveBrowserAccountSession(
      c.env.DB,
      c.env.JWT_SIGNING_KEY,
      c.req.header('cookie'),
      Date.now(),
      (code) => { denied = code; },
    );
    if (session && hasChangedClientIdentity(c, session.userId)) {
      return { session: null, identityChanged: true };
    }
    return session ? { session } : { session: null, ...(denied ? { denied } : {}) };
  }

  const signedShell = await resolveNativeShellSession(
    c.env.DB,
    authorization,
    nativeShellIssuer(c.env.SERVER_URL),
    Date.now(),
    (code) => { denied = code; },
  );
  if (signedShell) {
    if (hasChangedClientIdentity(c, signedShell.userId)) {
      return { session: null, identityChanged: true };
    }
    return { session: signedShell };
  }
  if (denied) return { session: null, denied };

  const bearerOutcome = await resolveBearerOutcome(c);
  if (bearerOutcome.identityChanged) return { session: null, identityChanged: true };
  if (bearerOutcome.denied) return { session: null, denied: bearerOutcome.denied };
  const bearer = bearerOutcome.auth;
  if (!bearer || bearer.nodeRole) return { session: null };
  const bearerToken = authorization.startsWith('Bearer ')
    ? authorization.slice('Bearer '.length)
    : '';
  if (!bearerToken) return { session: null };
  return {
    session: createBearerAccountSession({
      userId: bearer.userId,
      bearerToken,
      ...(bearer.keyId ? { apiKeyId: bearer.keyId } : {}),
    }),
  };
}

/**
 * Resolve ONLY a signed native-shell session (never falling back to browser cookies or
 * ordinary API keys), enforcing `X-IMCodes-Expected-User-Id` by default.
 */
export async function resolveNativeOnlyAccountSessionOutcome(
  c: AccountRouteContext,
): Promise<AccountSessionResolution> {
  let denied: AuthErrorCode | undefined;
  const session = await resolveNativeShellSession(
    c.env.DB,
    c.req.header('authorization'),
    nativeShellIssuer(c.env.SERVER_URL),
    Date.now(),
    (code) => { denied = code; },
  );
  if (session) {
    if (hasChangedClientIdentity(c, session.userId)) {
      return { session: null, identityChanged: true };
    }
    return { session };
  }
  return denied ? { session: null, denied } : { session: null };
}

/**
 * Resolve the account session used by remote-desktop Owner operations.
 *
 * A present Authorization header is authoritative: signed-shell sessions are
 * checked first, then normal account bearers (including the mobile app's
 * deck_ API key). Invalid or daemon-node bearers never fall back to cookies.
 */
export async function resolveRemoteDesktopAccountSession(
  c: AccountRouteContext,
): Promise<AccountSession | null> {
  return (await resolveRemoteDesktopAccountSessionOutcome(c)).session;
}

/**
 * Resolve an account session for Remote Desktop HTTP handlers, returning HTTP 403
 * `{ error: 'password_change_required' }` when the credential belongs to an active
 * user subject to forced password change, and preserving each route's normal 401
 * unauthenticated body otherwise.
 */
export async function requireRemoteDesktopAccountSession(
  c: AccountRouteContext & Pick<Context, 'json'>,
  options?: {
    unauthenticatedError?: string;
    nativeOnly?: boolean;
  },
): Promise<{ ok: true; session: AccountSession } | { ok: false; response: Response }> {
  const outcome = await resolveRemoteDesktopAccountSessionOutcome(c);
  if (outcome.identityChanged) {
    return {
      ok: false,
      response: c.json({ error: AUTH_IDENTITY_ERRORS.CHANGED }, 409),
    };
  }
  if (outcome.denied === AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED) {
    return {
      ok: false,
      response: c.json({ error: AUTH_ERROR_CODES.PASSWORD_CHANGE_REQUIRED }, 403),
    };
  }
  if (!outcome.session || (options?.nativeOnly && outcome.session.kind !== 'native')) {
    return {
      ok: false,
      response: c.json({ error: options?.unauthenticatedError ?? 'unauthorized' }, 401),
    };
  }
  return { ok: true, session: outcome.session };
}
