import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { DESKTOP_SETUP_CALLBACK_QUERY_PARAM, parseDesktopSetupCallbackUrl } from '../../../shared/desktop-setup-auth.js';
import { ACCOUNT_SESSION_JWT_TYPE } from '../../../shared/auth-token-types.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import type { Env } from '../env.js';
import { createUser, getSetting, getUserByPlatformId, updateUserStatus, upsertPlatformIdentity, withTransaction } from '../db/queries.js';
import { randomHex, sha256Hex, signJwt, verifyJwt } from '../security/crypto.js';
import { alignedSessionIssuedAt, evaluateUserAccess } from '../security/user-status.js';
import { getLoadedEnterpriseServerPlugin } from '../enterprise-host.js';
import { isSecureCookieRequest, upsertAccountSlotCookie } from './account-slots.js';
import logger from '../util/logger.js';

export type PrimaryOAuthProvider = 'github' | 'google';

export interface PrimaryOAuthConfig {
  provider: PrimaryOAuthProvider;
  callbackPath: string;
  buildAuthorizeUrl: (opts: {
    env: Env;
    stateJwt: string;
    redirectUri: string;
    reauth: boolean;
  }) => string;
  exchangeCodeForPlatformUser: (opts: {
    env: Env;
    code: string;
    redirectUri: string;
  }) => Promise<{ ok: true; platformUserId: string } | { ok: false; status: 502; error: string }>;
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Builds the set of allowed origins from env (`SERVER_URL` + `ALLOWED_ORIGINS`). */
export function allowedOAuthOrigins(env: { SERVER_URL: string; ALLOWED_ORIGINS?: string }): Set<string> {
  const list = new Set<string>();
  if (env.SERVER_URL) list.add(env.SERVER_URL.replace(/\/$/, ''));
  for (const o of (env.ALLOWED_ORIGINS ?? '').split(',')) {
    const t = o.trim();
    if (t) list.add(t.replace(/\/$/, ''));
  }
  return list;
}

/**
 * Resolves the current origin using the proxy-aware `resolvedHost` set by middleware
 * in `index.ts`. Falls back to `SERVER_URL` when the host is unknown or not allowlisted.
 */
export function resolveCurrentOAuthOrigin(
  c: { get(key: string): unknown; env: { SERVER_URL: string; ALLOWED_ORIGINS?: string; NODE_ENV?: string } },
): string {
  const protocol = c.env.NODE_ENV === 'production' ? 'https' : 'http';
  const host = c.get('resolvedHost') as string | null;
  const candidate = host ? `${protocol}://${host}` : null;
  if (candidate && allowedOAuthOrigins(c.env).has(candidate)) return candidate;
  return c.env.SERVER_URL;
}

/** Creates Hono start + callback routes for a primary account OAuth provider. */
export function createPrimaryOAuthRoutes(config: PrimaryOAuthConfig) {
  const routes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  const normalizedServerRedirectUri = (env: Env) => `${env.SERVER_URL.replace(/\/$/, '')}${config.callbackPath}`;

  routes.get('/', async (c): Promise<Response> => {
    const explicitOrigin = c.req.query('origin');
    const normalizedExplicit = explicitOrigin?.replace(/\/$/, '');
    const currentOrigin = normalizedExplicit && allowedOAuthOrigins(c.env).has(normalizedExplicit)
      ? normalizedExplicit
      : resolveCurrentOAuthOrigin(c);

    const rawDesktopCallback = c.req.query(DESKTOP_SETUP_CALLBACK_QUERY_PARAM);
    const desktopCallback = rawDesktopCallback !== undefined
      ? parseDesktopSetupCallbackUrl(rawDesktopCallback)?.href ?? null
      : null;
    if (rawDesktopCallback !== undefined && !desktopCallback) {
      return c.json({ error: 'invalid_desktop_callback' }, 400);
    }

    const stateValue = randomHex(32);
    const stateJwt = signJwt(
      {
        nonce: stateValue,
        origin: currentOrigin,
        provider: config.provider,
        ...(desktopCallback ? { desktopCallback } : {}),
      },
      c.env.JWT_SIGNING_KEY,
      600,
    );

    const isSecure = c.env.NODE_ENV === 'production';
    setCookie(c, 'oauth_state', stateValue, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'Lax',
      path: config.callbackPath,
      maxAge: 600,
    });

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');

    const redirectUri = normalizedServerRedirectUri(c.env);
    return c.redirect(
      config.buildAuthorizeUrl({
        env: c.env,
        stateJwt,
        redirectUri,
        reauth: c.req.query('reauth') === '1',
      }),
    );
  });

  const OAUTH_RELAY_KEY_ID = 'oauth-relay';
  const exchangePath = config.callbackPath.replace(/\/callback$/, '/exchange');

  type OAuthContext = Context<{ Bindings: Env; Variables: { userId: string; role: string } }>;

  function applyOAuthSessionCookies(c: OAuthContext, userId: string, accessToken: string, refreshRaw: string): void {
    const isSecure = isSecureCookieRequest(c);
    setCookie(c, 'rcc_session', accessToken, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 4 * 3600,
    });
    setCookie(c, 'rcc_refresh', refreshRaw, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 30 * 86400,
    });
    setCookie(c, 'rcc_csrf', randomHex(32), {
      httpOnly: false,
      secure: isSecure,
      sameSite: 'Lax',
      path: '/',
      maxAge: 30 * 86400,
    });
    upsertAccountSlotCookie(c, userId, refreshRaw, isSecure);
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
  }

  async function issueOAuthRelayToken(
    env: Env,
    userId: string,
    relayOrigin: string,
    desktopCallback: string | null,
  ): Promise<{ ok: true; relay: string } | { ok: false; code: string }> {
    const jti = randomHex(16);
    const relayNonce = `${OAUTH_RELAY_KEY_ID}:${jti}`;
    // Global expired-nonce cleanup stays outside the user-locked transaction.
    await env.DB.execute(
      'DELETE FROM auth_nonces WHERE key_id = $1 AND expires_at < $2',
      [OAUTH_RELAY_KEY_ID, Date.now()],
    );
    const relayIssue = await withTransaction(env.DB, async (tx) => {
      const lockedUser = await tx.queryOne<{ status: string; sessions_valid_after: string | number }>(
        'SELECT status, sessions_valid_after FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const access = lockedUser
        ? { status: lockedUser.status, sessionsValidAfter: Number(lockedUser.sessions_valid_after ?? 0) || 0 }
        : null;
      const decision = evaluateUserAccess(access);
      if (!decision.ok) {
        return { ok: false as const, code: decision.code };
      }
      const txNow = Date.now();
      const issuedSec = Math.floor(txNow / 1000);
      const relayExpSec = issuedSec + 120;
      // Cover the full verifyJwt validity window of the signed exp claim even if the transaction crosses a second boundary.
      const nonceExpiresAt = (relayExpSec + 1) * 1000;
      await tx.execute(
        'INSERT INTO auth_nonces (nonce, api_key, user_id, key_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [relayNonce, '', userId, OAUTH_RELAY_KEY_ID, nonceExpiresAt, txNow],
      );
      return { ok: true as const, issuedSec, relayExpSec };
    });
    if (!relayIssue.ok) {
      return { ok: false, code: relayIssue.code };
    }
    const relay = signJwt(
      {
        sub: userId,
        type: 'auth-relay',
        origin: relayOrigin,
        jti,
        iat: relayIssue.issuedSec,
        exp: relayIssue.relayExpSec,
        ...(desktopCallback ? { desktopCallback } : {}),
      },
      env.JWT_SIGNING_KEY,
      120,
    );
    return { ok: true, relay };
  }

  async function redeemOAuthRelayToken(
    env: Env,
    payload: { sub: string; jti: string },
    refreshHash: string,
    familyId: string,
    refreshId: string,
  ): Promise<{ ok: true; token: string } | { ok: false; status: 401 | 403; error: string }> {
    const relayUserId = payload.sub;
    const relayNonce = `${OAUTH_RELAY_KEY_ID}:${payload.jti}`;
    const relayPlugin = getLoadedEnterpriseServerPlugin();
    return withTransaction(env.DB, async (tx) => {
      // Acquire users row lock BEFORE touching auth_nonces so lock order matches disableUserEndingSessions.
      const lockedUser = await tx.queryOne<{ status: string; sessions_valid_after: string | number }>(
        'SELECT status, sessions_valid_after FROM users WHERE id = $1 FOR UPDATE',
        [relayUserId],
      );
      const access = lockedUser
        ? { status: lockedUser.status, sessionsValidAfter: Number(lockedUser.sessions_valid_after ?? 0) || 0 }
        : null;
      const relayDecision = evaluateUserAccess(access);
      if (!relayDecision.ok) {
        return { ok: false as const, status: 403 as const, error: relayDecision.code };
      }
      if (relayPlugin?.canUseExternalAuth && !(await relayPlugin.canUseExternalAuth(tx, relayUserId))) {
        return { ok: false as const, status: 403 as const, error: AUTH_ERROR_CODES.ENTERPRISE_MANAGED_AUTH };
      }
      const txNow = Date.now();
      const consumedNonce = await tx.queryOne<{ user_id: string }>(
        'DELETE FROM auth_nonces WHERE nonce = $1 AND user_id = $2 AND expires_at > $3 AND key_id = $4 RETURNING user_id',
        [relayNonce, payload.sub, txNow, OAUTH_RELAY_KEY_ID],
      );
      if (!consumedNonce) {
        return { ok: false as const, status: 401 as const, error: 'relay_token_replayed' };
      }
      await tx.execute(
        'INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [refreshId, payload.sub, refreshHash, familyId, txNow + 30 * 24 * 3600 * 1000, txNow],
      );
      const token = signJwt(
        { sub: payload.sub, type: ACCOUNT_SESSION_JWT_TYPE, iat: alignedSessionIssuedAt(access?.sessionsValidAfter ?? 0, txNow) },
        env.JWT_SIGNING_KEY,
        4 * 3600,
      );
      return { ok: true as const, token };
    });
  }

  function renderOAuthHandoverPage(c: OAuthContext, opts: { relayToken: string; redirectTo: string }): Response {
    const cspNonce = randomHex(16);
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'nonce-${cspNonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    const configJson = safeInlineJson({
      relayToken: opts.relayToken,
      exchangePath,
      redirectTo: opts.redirectTo,
    });
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Completing sign-in</title>
<style nonce="${cspNonce}">body{font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}main{text-align:center;padding:24px;max-width:360px}button{margin-top:12px;padding:8px 16px;border-radius:6px;border:1px solid #475569;background:#1e293b;color:#f8fafc;cursor:pointer}</style>
</head><body><main><p id="status">Completing sign-in...</p><button id="retry" type="button" hidden>Retry</button></main>
<script nonce="${cspNonce}">
(function () {
  var cfg = ${configJson};
  var tabId = 'oauth-' + Math.random().toString(36).slice(2);
  var LOCK_NAME = 'imcodes-auth-cookie-mutex';
  var LEASE_KEY = 'imcodes_auth_cookie_lock_v1';
  var ACTIVE_USER_KEY = 'imcodes_cookie_active_user_v1';
  var LEASE_MS = 15000;
  var statusEl = document.getElementById('status');
  var retryBtn = document.getElementById('retry');
  var channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('imcodes-auth-refresh') : null;
  function publish(msg) {
    if (channel) { try { channel.postMessage(msg); } catch (_) {} }
  }
  function showError(msg) {
    if (statusEl) statusEl.textContent = msg;
    if (retryBtn) retryBtn.hidden = false;
  }
  function withLocalStorageLock(fn) {
    return (async function () {
      if (typeof localStorage === 'undefined') throw new Error('auth_cookie_mutex_unavailable');
      var token = tabId + '-' + Math.random().toString(36).slice(2);
      var deadline = Date.now() + LEASE_MS;
      var acquired = false;
      while (true) {
        var now = Date.now();
        var expired = true;
        try {
          var raw = localStorage.getItem(LEASE_KEY);
          if (raw) {
            var parsed = JSON.parse(raw);
            if (parsed && typeof parsed.expiresAt === 'number' && parsed.expiresAt > now) expired = false;
          }
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw new Error('auth_cookie_mutex_unavailable');
        }
        if (expired) {
          try {
            localStorage.setItem(LEASE_KEY, JSON.stringify({ owner: tabId, token: token, expiresAt: now + LEASE_MS }));
            var confirmed = JSON.parse(localStorage.getItem(LEASE_KEY) || 'null');
            if (confirmed && confirmed.token === token) { acquired = true; break; }
          } catch (_) {
            throw new Error('auth_cookie_mutex_unavailable');
          }
        }
        if (Date.now() >= deadline) throw new Error('auth_cookie_mutex_busy');
        await new Promise(function (r) { setTimeout(r, 30); });
      }
      if (!acquired) throw new Error('auth_cookie_mutex_busy');
      var renew = setInterval(function () {
        try {
          var cur = JSON.parse(localStorage.getItem(LEASE_KEY) || 'null');
          if (cur && cur.token === token) {
            localStorage.setItem(LEASE_KEY, JSON.stringify({ owner: tabId, token: token, expiresAt: Date.now() + LEASE_MS }));
          }
        } catch (_) {}
      }, 5000);
      try {
        return await fn();
      } finally {
        clearInterval(renew);
        try {
          var cur = JSON.parse(localStorage.getItem(LEASE_KEY) || 'null');
          if (cur && cur.token === token) localStorage.removeItem(LEASE_KEY);
        } catch (_) {}
        publish({ type: 'cookie-op-done', owner: tabId });
      }
    })();
  }
  async function withCookieMutex(fn) {
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var acquired = false;
      var timedOut = false;
      var timer = controller ? setTimeout(function () {
        if (!acquired) { timedOut = true; controller.abort(); }
      }, LEASE_MS) : null;
      try {
        return await navigator.locks.request(LOCK_NAME, controller ? { signal: controller.signal } : {}, function () {
          if (timedOut) throw new Error('auth_cookie_mutex_busy');
          acquired = true;
          if (timer !== null) clearTimeout(timer);
          return fn();
        });
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
    return withLocalStorageLock(fn);
  }
  async function completeHandover() {
    if (retryBtn) retryBtn.hidden = true;
    if (statusEl) statusEl.textContent = 'Completing sign-in...';
    try {
      var result = await withCookieMutex(async function () {
        var r = await fetch(cfg.exchangePath, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ relayToken: cfg.relayToken }),
        });
        if (!r.ok) throw new Error('exchange_failed_' + r.status);
        var data = await r.json();
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem(ACTIVE_USER_KEY, JSON.stringify({
              userId: data.userId || null,
              tabId: tabId,
              seq: Date.now(),
            }));
          }
        } catch (_) {}
        publish({ type: 'account-changed', userId: data.userId || null, owner: tabId });
        return data;
      });
      if (channel) { try { channel.close(); } catch (_) {} }
      window.location.replace((result && result.redirectTo) || cfg.redirectTo || '/');
    } catch (_) {
      showError('Sign-in handover could not complete. Please retry.');
    }
  }
  if (retryBtn) retryBtn.addEventListener('click', function () { void completeHandover(); });
  void completeHandover();
})();
</script></body></html>`;
    return c.html(html);
  }

  routes.get('/callback', async (c): Promise<Response> => {
    const code = c.req.query('code');
    const state = c.req.query('state');
    const relayToken = c.req.query('relay_token');

    const allowed = allowedOAuthOrigins(c.env);
    const actualOrigin = resolveCurrentOAuthOrigin(c);

    if (relayToken) {
      const payload = verifyJwt(relayToken, c.env.JWT_SIGNING_KEY);
      if (
        !payload
        || payload.type !== 'auth-relay'
        || typeof payload.sub !== 'string'
        || !payload.sub
        || typeof payload.jti !== 'string'
        || !payload.jti
      ) {
        return c.json({ error: 'invalid_relay_token' }, 401);
      }
      if (typeof payload.origin !== 'string' || payload.origin !== actualOrigin) {
        return c.json({ error: 'invalid_relay_origin' }, 401);
      }
      const desktopCallback = typeof payload.desktopCallback === 'string'
        ? parseDesktopSetupCallbackUrl(payload.desktopCallback)?.href ?? null
        : null;
      const safeTarget = allowed.has(payload.origin) ? payload.origin : c.env.SERVER_URL;

      if (!desktopCallback) {
        // Web handover: serve same-origin handover page without issuing cookies on GET so
        // the client acquires the cross-tab cookie mutex before calling POST /exchange.
        return renderOAuthHandoverPage(c, { relayToken, redirectTo: safeTarget });
      }

      const refreshRaw = randomHex(32);
      const refreshHash = sha256Hex(refreshRaw);
      const familyId = randomHex(16);
      const refreshId = randomHex(16);
      const relayResult = await redeemOAuthRelayToken(
        c.env,
        { sub: payload.sub, jti: payload.jti },
        refreshHash,
        familyId,
        refreshId,
      );
      if (!relayResult.ok) {
        return c.json({ error: relayResult.error }, relayResult.status);
      }
      applyOAuthSessionCookies(c, payload.sub, relayResult.token, refreshRaw);
      const dest = new URL('/', safeTarget);
      dest.searchParams.set(DESKTOP_SETUP_CALLBACK_QUERY_PARAM, desktopCallback);
      return c.redirect(dest.toString());
    }

    if (!code || !state) {
      return c.json({ error: 'missing_params' }, 400);
    }

    const statePayload = verifyJwt(state, c.env.JWT_SIGNING_KEY) as {
      nonce?: string;
      origin?: string;
      provider?: string;
      desktopCallback?: unknown;
    } | null;
    if (!statePayload || !statePayload.nonce || (statePayload.provider && statePayload.provider !== config.provider)) {
      return c.json({ error: 'invalid_state' }, 400);
    }

    const targetOrigin = statePayload.origin ?? null;
    const desktopCallback = typeof statePayload.desktopCallback === 'string'
      ? parseDesktopSetupCallbackUrl(statePayload.desktopCallback)?.href ?? null
      : null;

    logger.info({ provider: config.provider, targetOrigin, actualOrigin }, 'oauth callback: origin detection');

    const cookieState = getCookie(c, 'oauth_state');
    const isCrossDomain = Boolean(
      targetOrigin && targetOrigin !== actualOrigin && allowed.has(targetOrigin),
    );

    if (!isCrossDomain) {
      if (!cookieState || statePayload.nonce !== cookieState) {
        logger.warn({ provider: config.provider, hasCookie: !!cookieState, targetOrigin, actualOrigin }, 'oauth callback: state_mismatch');
        return c.json({ error: 'state_mismatch' }, 400);
      }
      deleteCookie(c, 'oauth_state', { path: config.callbackPath });
    } else {
      logger.info({ provider: config.provider, targetOrigin }, 'oauth callback: cross-domain relay, skipping cookie check');
    }

    const exchanged = await config.exchangeCodeForPlatformUser({
      env: c.env,
      code,
      redirectUri: normalizedServerRedirectUri(c.env),
    });
    if (!exchanged.ok) {
      return c.json({ error: exchanged.error }, exchanged.status);
    }

    let user = await getUserByPlatformId(c.env.DB, config.provider, exchanged.platformUserId);
    if (!user) {
      const regEnabled = await getSetting(c.env.DB, 'registration_enabled');
      if (regEnabled === 'false') {
        return c.json({ error: AUTH_ERROR_CODES.REGISTRATION_DISABLED }, 403);
      }
      const requireApproval = await getSetting(c.env.DB, 'require_approval');
      user = await withTransaction(c.env.DB, async (tx) => {
        const created = await createUser(tx, randomHex(16));
        if (requireApproval === 'true') {
          await updateUserStatus(tx, created.id, 'pending');
        }
        await upsertPlatformIdentity(tx, randomHex(16), created.id, config.provider, exchanged.platformUserId);
        return created;
      });
    }
    const userId = user.id;
    const plugin = getLoadedEnterpriseServerPlugin();
    if (plugin?.canUseExternalAuth && !(await plugin.canUseExternalAuth(c.env.DB, userId))) {
      return c.json({ error: AUTH_ERROR_CODES.ENTERPRISE_MANAGED_AUTH }, 403);
    }

    if (isCrossDomain && targetOrigin) {
      const relayIssue = await issueOAuthRelayToken(c.env, userId, targetOrigin, desktopCallback);
      if (!relayIssue.ok) {
        return c.json({ error: relayIssue.code }, 403);
      }
      const relayUrl = new URL(`${targetOrigin}${config.callbackPath}`);
      relayUrl.searchParams.set('relay_token', relayIssue.relay);
      logger.info({ provider: config.provider, targetOrigin }, 'oauth callback: relaying to proxy domain with token');
      return c.redirect(relayUrl.toString());
    }

    const safeTarget = (targetOrigin && allowed.has(targetOrigin)) ? targetOrigin : c.env.SERVER_URL;
    if (!desktopCallback) {
      const relayIssue = await issueOAuthRelayToken(c.env, userId, actualOrigin, null);
      if (!relayIssue.ok) {
        return c.json({ error: relayIssue.code }, 403);
      }
      return renderOAuthHandoverPage(c, { relayToken: relayIssue.relay, redirectTo: safeTarget });
    }

    const refreshRaw = randomHex(32);
    const refreshHash = sha256Hex(refreshRaw);
    const familyId = randomHex(16);
    const refreshId = randomHex(16);
    const sessionTx = await withTransaction(c.env.DB, async (tx) => {
      const lockedUser = await tx.queryOne<{ status: string; sessions_valid_after: string | number }>(
        'SELECT status, sessions_valid_after FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      const txDecision = evaluateUserAccess(
        lockedUser ? { status: lockedUser.status, sessionsValidAfter: Number(lockedUser.sessions_valid_after ?? 0) || 0 } : null,
      );
      if (!txDecision.ok) return { ok: false as const, code: txDecision.code };
      const txNow = Date.now();
      await tx.execute(
        'INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [refreshId, userId, refreshHash, familyId, txNow + 30 * 24 * 3600 * 1000, txNow],
      );
      const token = signJwt(
        { sub: userId, type: ACCOUNT_SESSION_JWT_TYPE, iat: alignedSessionIssuedAt(Number(lockedUser!.sessions_valid_after ?? 0) || 0, txNow) },
        c.env.JWT_SIGNING_KEY,
        4 * 3600,
      );
      return { ok: true as const, token };
    });
    if (!sessionTx.ok) return c.json({ error: sessionTx.code }, 403);

    applyOAuthSessionCookies(c, userId, sessionTx.token, refreshRaw);
    const dest = new URL('/', safeTarget);
    dest.searchParams.set(DESKTOP_SETUP_CALLBACK_QUERY_PARAM, desktopCallback);
    return c.redirect(dest.toString());
  });

  routes.post('/exchange', async (c): Promise<Response> => {
    const body = await c.req.json<{ relayToken?: unknown }>().catch(() => null);
    const relayToken = body && typeof body.relayToken === 'string' ? body.relayToken : '';
    if (!relayToken) {
      return c.json({ error: 'invalid_body' }, 400);
    }

    const actualOrigin = resolveCurrentOAuthOrigin(c);
    const originHeader = c.req.header('Origin');
    if (originHeader && originHeader.replace(/\/$/, '') !== actualOrigin) {
      return c.json({ error: 'invalid_origin' }, 403);
    }

    const payload = verifyJwt(relayToken, c.env.JWT_SIGNING_KEY);
    if (
      !payload
      || payload.type !== 'auth-relay'
      || typeof payload.sub !== 'string'
      || !payload.sub
      || typeof payload.jti !== 'string'
      || !payload.jti
    ) {
      return c.json({ error: 'invalid_relay_token' }, 401);
    }
    if (typeof payload.origin !== 'string' || payload.origin !== actualOrigin) {
      return c.json({ error: 'invalid_relay_origin' }, 401);
    }

    const refreshRaw = randomHex(32);
    const refreshHash = sha256Hex(refreshRaw);
    const familyId = randomHex(16);
    const refreshId = randomHex(16);
    const redeemed = await redeemOAuthRelayToken(
      c.env,
      { sub: payload.sub, jti: payload.jti },
      refreshHash,
      familyId,
      refreshId,
    );
    if (!redeemed.ok) {
      return c.json({ error: redeemed.error }, redeemed.status);
    }

    applyOAuthSessionCookies(c, payload.sub, redeemed.token, refreshRaw);
    const allowed = allowedOAuthOrigins(c.env);
    const safeTarget = allowed.has(payload.origin) ? payload.origin : c.env.SERVER_URL;
    return c.json({ ok: true, userId: payload.sub, redirectTo: safeTarget });
  });

  return routes;
}
