import type { Context } from 'hono';
import type { Env } from '../env.js';
import type { AuthErrorCode } from '../../../shared/auth-error-codes.js';
import { resolveBearerOutcome } from '../security/authorization.js';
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
    return session ? { session } : { session: null, ...(denied ? { denied } : {}) };
  }

  const signedShell = await resolveNativeShellSession(
    c.env.DB,
    authorization,
    nativeShellIssuer(c.env.SERVER_URL),
    Date.now(),
    (code) => { denied = code; },
  );
  if (signedShell) return { session: signedShell };
  if (denied) return { session: null, denied };

  const bearerOutcome = await resolveBearerOutcome(c);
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
