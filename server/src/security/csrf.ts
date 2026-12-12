/**
 * CSRF protection middleware.
 * Required after switching browser auth from Bearer to HttpOnly cookie.
 *
 * Protection strategy (double-submit cookie):
 * - On login: server sets rcc_csrf cookie (non-HttpOnly, readable by JS)
 * - Frontend: attaches X-CSRF-Token header on every non-GET request
 * - Middleware: verifies header == cookie and Origin is trusted
 *
 * Skip conditions (no CSRF check):
 * - Safe methods: GET, HEAD, OPTIONS
 * - Bearer auth: Authorization header present → API key / daemon / CLI path
 */

import type { Context, Next } from 'hono';
import { CONTROLLED_NODE_INSTALL_PAYLOAD_PATH } from '../../../shared/controlled-node-install.js';
import { getCookie } from 'hono/cookie';
import type { Env } from '../env.js';
import logger from '../util/logger.js';
import { COOKIE_SESSION, COOKIE_CSRF, COOKIE_ACCOUNTS, HEADER_CSRF } from '../../../shared/cookie-names.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function csrfMiddleware() {
  return async (c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> => {
    const method = c.req.method.toUpperCase();

    // Safe methods pass through
    if (SAFE_METHODS.has(method)) { await next(); return; }

    const path = new URL(c.req.url).pathname;

    // Passkey endpoints use challenge-response which is inherently CSRF-safe
    if (path.startsWith('/api/auth/passkey/')) { await next(); return; }

    // Logout must work even when CSRF token is stale/missing — otherwise
    // users get stuck in a broken session they can't escape. However, explicit
    // multi-account logout options ({ all: true } or { userId }) touch saved-slot
    // cookies and MUST pass Origin + double-submit CSRF checks (no Bearer bypass).
    let isExplicitMultiAccountLogout = false;
    if (path === '/api/auth/logout') {
      try {
        const cloned = c.req.raw.clone();
        const body = await cloned.json() as { all?: unknown; userId?: unknown } | null;
        isExplicitMultiAccountLogout = Boolean(
          body && typeof body === 'object' && (body.all === true || (typeof body.userId === 'string' && body.userId.length > 0)),
        );
      } catch {
        isExplicitMultiAccountLogout = false;
      }
      if (!isExplicitMultiAccountLogout) { await next(); return; }
    }

    // Password login sets its own session — no existing session to CSRF-attack
    if (path === '/api/auth/password/login') { await next(); return; }

    // Password registration — same rationale as login
    if (path === '/api/auth/password/register') { await next(); return; }

    // Unauthenticated email OTP & password reset flows must work even if a stale cookie remains
    if (path === '/api/auth/password/reset' || path === '/api/auth/email/send-code') { await next(); return; }

    // Token exchange & primary OAuth handover exchange redeem a single-use,
    // origin-bound cryptographic nonce/relayToken (inherently CSRF-safe and
    // must overwrite any prior session cookie when switching accounts via OAuth).
    if (
      path === '/api/auth/token-exchange'
      || path === '/api/auth/github/exchange'
      || path === '/api/auth/google/exchange'
    ) { await next(); return; }

    // QR auth create/poll/exchange are unauthenticated challenge-secret endpoints
    // (`/api/qr-auth/confirm` remains strictly CSRF-protected).
    if (
      path === '/api/qr-auth/create'
      || path === '/api/qr-auth/poll'
      || path === '/api/qr-auth/exchange'
    ) { await next(); return; }

    // Token refresh must bypass CSRF — it's the recovery mechanism when CSRF
    // cookie has expired. Refresh uses HttpOnly refresh_token cookie which
    // is not accessible to JS, providing equivalent CSRF protection.
    if (path === '/api/auth/refresh') { await next(); return; }

    // WOPI endpoints (/api/wopi/*) are called server-to-server by Collabora Online
    // using a signed file-bound access_token, never browser session cookies.
    if (path.startsWith('/api/wopi/')) { await next(); return; }

    // Controlled-node downloads are authorized exclusively by a short-lived,
    // high-entropy ticket in the request body (or Bearer header), never by the
    // browser session cookie. The bootstrap bridge uses a plain HTML form so
    // the browser can stream the executable without buffering it in the SPA;
    // forms cannot attach the double-submit CSRF header and some isolated
    // browser windows send `Origin: null`. The ticket remains the sole gate.
    // The CLI one-liner payload exchange (`install-payload`) posts the same ticket without cookies.
    if (path === '/api/enroll/v2/download' || path === CONTROLLED_NODE_INSTALL_PAYLOAD_PATH) { await next(); return; }

    const isCookieOnlyAccountOp = path === '/api/auth/switch-account' || isExplicitMultiAccountLogout;

    // Bearer auth (API key, daemon, CLI) skips CSRF — never for cookie-consuming multi-account endpoints
    const authHeader = c.req.header('Authorization');
    if (authHeader?.startsWith('Bearer ') && !isCookieOnlyAccountOp) { await next(); return; }

    const sessionCookie = getCookie(c, COOKIE_SESSION);
    const hasSwitchAccountsCookie = isCookieOnlyAccountOp && Boolean(getCookie(c, COOKIE_ACCOUNTS));
    const rawOrigin = c.req.header('Origin') ?? c.req.header('Referer');

    if (sessionCookie || hasSwitchAccountsCookie) {
      // Cookie-authenticated browser request:
      // 1. Require origin presence (missing origin → 403 in production)
      // 2. Exact origin match (no prefix matching — prevents subdomain bypass)
      // 3. Double-submit CSRF token must match
      if (!rawOrigin) {
        if (c.env.NODE_ENV !== 'development') {
          return c.json({ error: 'csrf_rejected', reason: 'missing_origin' }, 403);
        }
      } else if (!validateOrigin(rawOrigin, c.env)) {
        return c.json({ error: 'csrf_rejected', reason: 'invalid_origin' }, 403);
      }

      const csrfCookie = getCookie(c, COOKIE_CSRF);
      const csrfHeader = c.req.header(HEADER_CSRF);
      if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
        logger.warn({ path, hasCookie: !!csrfCookie, hasHeader: !!csrfHeader }, '[csrf] token mismatch — rejecting');
        return c.json({ error: 'csrf_rejected', reason: 'token_mismatch' }, 403);
      }
    }
    // No session cookie → nothing to CSRF-attack. Skip origin validation.
    // Endpoints like passkey auth use challenge-response which is stronger than CSRF.

    await next();
  };
}

function validateOrigin(rawOrigin: string, env: Env): boolean {
  // Normalize to protocol+host to handle Referer (which includes path) and
  // prevent prefix-bypass attacks (e.g. https://app.example.com.evil.tld).
  let normalized: string;
  try {
    const url = new URL(rawOrigin);
    normalized = `${url.protocol}//${url.host}`;
  } catch {
    return false;
  }

  if (!env.ALLOWED_ORIGINS) {
    // Development: allow all when ALLOWED_ORIGINS is unset
    return env.NODE_ENV === 'development';
  }

  // Include SERVER_URL alongside ALLOWED_ORIGINS (matches CORS middleware behavior).
  // This ensures same-origin requests from ASWebAuthenticationSession (native passkey flow)
  // pass CSRF validation when the server's own origin is SERVER_URL.
  const allowed = [
    ...(env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    ...(env.SERVER_URL ? [env.SERVER_URL.replace(/\/$/, '')] : []),
  ];
  // Exact match only — no startsWith to prevent subdomain prefix bypass
  return allowed.some((a) => normalized === a);
}
